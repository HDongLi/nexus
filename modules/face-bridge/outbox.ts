import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import { createDispatcher, type TimerHandle, type Timers } from "@nexus/timers";
import type { FaceBridgeRepo } from "./repo.ts";
import type { OutboxRow } from "./schema.ts";
import type { FaceBridgeLog, FaceBridgeRuntimeConfig, FaceBridgeTuning } from "./shared.ts";
import type { OutboxKind } from "./shared-types.ts";
import type { BridgeM2mEndpointPath, BridgeTransport } from "./transport.ts";

/**
 * 持久化退避发件箱调度器与过期票据/随机数清扫循环（2026-12-10 T-0117，设计 2B §4.1..§4.3）：
 * - 单批最多取 20 条到期 pending 任务；
 * - 网络超时、不可达或对端 5xx/429 按 min(300s, 2s * 2^attempts) 指数退避重试（上限 12 次后标 failed 并告警）；
 * - 关停时清理清扫定时器并等待在途一拍优雅排空。
 */

export const OUTBOX_BATCH_LIMIT = 20;
export const OUTBOX_MAX_ATTEMPTS = 12;
export const OUTBOX_FAILED_EVENT = "face-bridge.outbox.failed" as const;

export function computeOutboxBackoffSeconds(attemptsBeforeIncrement: number): number {
  const safeExp = Math.max(0, Math.min(attemptsBeforeIncrement, 10));
  return Math.min(300, 2 * 2 ** safeExp);
}

interface OutboxTargetPeer {
  baseUrl: string;
  senderNodeId: string;
  sharedSecret: string;
}

function resolveTargetPeer(
  config: FaceBridgeRuntimeConfig,
  targetNode: string,
): OutboxTargetPeer | undefined {
  if (config.mode === "prod") {
    if (targetNode !== "dev") return undefined;
    return {
      baseUrl: config.devBaseUrl,
      senderNodeId: config.nodeId,
      sharedSecret: config.sharedSecret,
    };
  }
  if (config.mode === "dev") {
    const peer = config.peers.find((item) => item.nodeId === targetNode);
    if (peer === undefined || peer.baseUrl === undefined) return undefined;
    return {
      baseUrl: peer.baseUrl,
      senderNodeId: "dev",
      sharedSecret: peer.sharedSecret,
    };
  }
  return undefined;
}

function endpointAndBodyOf(
  kind: OutboxKind,
  rows: readonly OutboxRow[],
): { endpointPath: BridgeM2mEndpointPath; body: unknown } {
  if (kind === "roster_sync") {
    return {
      endpointPath: "/api/v1/bridge/m2m/roster",
      body: { users: rows.map((row) => row.payload) },
    };
  }
  const single = rows[0]!;
  if (kind === "feedback_submit" || kind === "feedback_reply") {
    return {
      endpointPath: "/api/v1/bridge/m2m/feedback",
      body: { kind, ...single.payload },
    };
  }
  if (kind === "ai_gateway_telemetry") {
    return {
      endpointPath: "/api/v1/bridge/m2m/ai-gateway-telemetry",
      body: single.payload,
    };
  }
  return {
    endpointPath: "/api/v1/bridge/m2m/feedback-updates",
    body: single.payload,
  };
}

export interface FaceBridgeOutboxRunner {
  enqueue(input: {
    targetNode: string;
    kind: OutboxKind;
    dedupeKey: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
  flush(): Promise<void>;
  start(): void;
  shutdown(): Promise<void>;
}

export function createFaceBridgeOutboxRunner(deps: {
  db: Db;
  repo: FaceBridgeRepo;
  config: FaceBridgeRuntimeConfig;
  transport: BridgeTransport;
  timers: Timers;
  now: () => Date;
  log: FaceBridgeLog;
  tuning: FaceBridgeTuning;
  eventLog?: Pick<EventLog, "emit"> | undefined;
}): FaceBridgeOutboxRunner {
  let cleanupTimer: TimerHandle | undefined;
  let started = false;
  let stopping = false;

  const failOrRetryRows = async (
    rows: readonly OutboxRow[],
    reason: string,
    permanent: boolean,
  ): Promise<void> => {
    const current = deps.now();
    for (const row of rows) {
      const nextAttempts = row.attempts + 1;
      if (permanent || nextAttempts >= OUTBOX_MAX_ATTEMPTS) {
        await deps.repo.markOutboxFailed(deps.db, [row.id], {
          attempts: nextAttempts,
          lastError: reason,
        });
        deps.log.warn(
          {
            outboxId: row.id,
            targetNode: row.targetNode,
            kind: row.kind,
            attempts: nextAttempts,
            reason,
          },
          "跨面发件箱任务达到重试上限或永久拒绝，已标记 failed",
        );
        if (deps.eventLog !== undefined) {
          await deps.eventLog
            .emit({
              type: OUTBOX_FAILED_EVENT,
              source: "face-bridge",
              subject: row.dedupeKey,
              payload: {
                outboxId: row.id,
                targetNode: row.targetNode,
                kind: row.kind,
                attempts: nextAttempts,
              },
              occurredAt: current.toISOString(),
            })
            .catch(() => undefined);
        }
      } else {
        const backoffSec = computeOutboxBackoffSeconds(row.attempts);
        await deps.repo.markOutboxRetry(deps.db, [row.id], {
          attempts: nextAttempts,
          nextAttemptAt: new Date(current.getTime() + backoffSec * 1000),
          lastError: reason,
        });
      }
    }
  };

  const deliverGroup = async (
    targetNode: string,
    kind: OutboxKind,
    rows: readonly OutboxRow[],
  ): Promise<void> => {
    const peer = resolveTargetPeer(deps.config, targetNode);
    if (peer === undefined) {
      await failOrRetryRows(rows, `未配置目标对端节点 ${targetNode} 的出站基址`, true);
      return;
    }
    const { endpointPath, body } = endpointAndBodyOf(kind, rows);
    try {
      const reply = await deps.transport({
        baseUrl: peer.baseUrl,
        endpointPath,
        senderNodeId: peer.senderNodeId,
        sharedSecret: peer.sharedSecret,
        body,
        now: deps.now,
        maxResponseBytes: deps.tuning.maxBodyBytes,
      });
      if (reply.status >= 200 && reply.status < 300) {
        await deps.repo.markOutboxDelivered(deps.db, rows, deps.now());
        return;
      }
      const permanent4xx =
        reply.status >= 400 &&
        reply.status < 500 &&
        reply.status !== 408 &&
        reply.status !== 429 &&
        !(kind === "feedback_reply" && reply.status === 404);
      await failOrRetryRows(rows, `对端返回 HTTP ${String(reply.status)}`, permanent4xx);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "跨面网络传输异常";
      await failOrRetryRows(rows, message, false);
    }
  };

  const runTick = async (): Promise<void> => {
    if (deps.config.mode === "disabled" || stopping) return;
    const due = await deps.repo.listDueOutbox(deps.db, deps.now(), OUTBOX_BATCH_LIMIT);
    if (due.length === 0) return;

    // 同一 targetNode 的连续 roster_sync 合并为单次批量请求投递，其余按 FIFO 逐条投递保序。
    let idx = 0;
    while (idx < due.length && !stopping) {
      const first = due[idx]!;
      if (first.kind === "roster_sync") {
        const batch: OutboxRow[] = [first];
        idx += 1;
        while (
          idx < due.length &&
          due[idx]!.kind === "roster_sync" &&
          due[idx]!.targetNode === first.targetNode
        ) {
          batch.push(due[idx]!);
          idx += 1;
        }
        await deliverGroup(first.targetNode, "roster_sync", batch);
      } else {
        idx += 1;
        await deliverGroup(first.targetNode, first.kind as OutboxKind, [first]);
      }
    }
  };

  const dispatcher = createDispatcher({
    runTick,
    hasOpenWork: () => deps.repo.hasPendingOutbox(deps.db),
    timers: deps.timers,
    tickMs: deps.tuning.outboxTickMs,
    shutdownWaitMs: deps.tuning.shutdownWaitMs,
    log: deps.log,
  });

  const scheduleCleanup = (): void => {
    if (stopping || deps.config.mode === "disabled") return;
    cleanupTimer = deps.timers.set(() => {
      cleanupTimer = undefined;
      const at = deps.now();
      void Promise.all([
        deps.repo.pruneExpiredTickets(deps.db, at),
        deps.repo.pruneExpiredNonces(deps.db, at),
      ])
        .catch((err: unknown) => {
          deps.log.error({ err }, "清理过期跨面单点票据或随机数失败");
        })
        .finally(() => {
          scheduleCleanup();
        });
    }, deps.tuning.cleanupIntervalMs);
  };

  return {
    async enqueue(input) {
      if (deps.config.mode === "disabled") return;
      await deps.repo.upsertPendingOutbox(deps.db, { ...input, now: deps.now() });
      if (!stopping) dispatcher.wake();
    },
    async flush() {
      await dispatcher.runTick();
      await dispatcher.whenIdle();
    },
    start() {
      if (started || deps.config.mode === "disabled") return;
      started = true;
      scheduleCleanup();
      dispatcher.wake();
    },
    async shutdown() {
      stopping = true;
      if (cleanupTimer !== undefined) {
        deps.timers.clear(cleanupTimer);
        cleanupTimer = undefined;
      }
      await dispatcher.shutdown();
    },
  };
}
