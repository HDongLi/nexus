import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import { createRealTimers, type Timers } from "@nexus/timers";
import type { ZodType } from "zod";
import { payloadSchemas } from "./events.ts";
import { createStalkerRepo, type StalkerRepo } from "./repo.ts";

/**
 * 在途任务球权计分牌共享依赖与上下文（2026-12-10 T-0120，设计 3A §3.1）。
 * 严守「只做权威球权计分牌与超期吹哨人，绝不当派单邮差」铁律：
 * 零 import / 零调用 sessions、queue、deploy、face-bridge、feedback、cybernetics。
 */

export const STALKER_CONSUMER_NAME = "stalker-main" as const;

export interface StalkerCaller {
  id: string;
  isAdmin: boolean;
  groupIds: string[];
}

export interface StalkerLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  info?(info: Record<string, unknown>, message: string): void;
}

export interface StalkerTuning {
  /** EventLog 游标定时兜底轮询周期（ADR 0008，缺省 2 秒）。 */
  pollIntervalMs: number;
  /** 死线违约扫描周期（设计 3A §3.3，缺省 15 秒）。 */
  overdueScanMs: number;
  /** 单批游标消费上限（缺省 100）。 */
  batchLimit: number;
}

export const DEFAULT_STALKER_TUNING: Readonly<StalkerTuning> = {
  pollIntervalMs: 2_000,
  overdueScanMs: 15_000,
  batchLimit: 100,
};

export interface StalkerDeps {
  db: Db;
  repo?: StalkerRepo | undefined;
  eventLog: Pick<EventLog, "emit" | "listAfter" | "subscribe" | "notify">;
  /** 工程编辑可见性只读判定（组合根接 projects.service.canEdit）。 */
  canEditProject: (caller: StalkerCaller, projectId: string) => Promise<boolean>;
  /** 调用方有编辑权的工程编号清单（组合根接 projects.service.listEditable）。 */
  listEditableProjectIds: (caller: StalkerCaller) => Promise<readonly string[]>;
  /** 调用方是否为指定工程的工程管理员（组合根接 projects.service.isProjectAdmin）。 */
  isProjectAdmin: (projectId: string, userId: string) => Promise<boolean>;
  /** 调用方直接担任工程管理员的工程编号清单（可选，接 projects.service.listAdministeredProjectIds）。 */
  listAdministeredProjectIds?: ((userId: string) => Promise<readonly string[]>) | undefined;
  timers?: Timers | undefined;
  log?: StalkerLog | undefined;
  now?: (() => Date) | undefined;
  tuning?: Partial<StalkerTuning> | undefined;
}

export interface ResolvedStalkerDeps {
  db: Db;
  repo: StalkerRepo;
  eventLog: Pick<EventLog, "emit" | "listAfter" | "subscribe" | "notify">;
  canEditProject: (caller: StalkerCaller, projectId: string) => Promise<boolean>;
  listEditableProjectIds: (caller: StalkerCaller) => Promise<readonly string[]>;
  isProjectAdmin: (projectId: string, userId: string) => Promise<boolean>;
  listAdministeredProjectIds: (userId: string) => Promise<readonly string[]>;
  timers: Timers;
  log: StalkerLog;
  now: () => Date;
  tuning: StalkerTuning;
}

export interface StalkerContext {
  deps: ResolvedStalkerDeps;
  now(): Date;
  emit(
    tx: Tx | undefined,
    type: string,
    payload: unknown,
    options?: { subject?: string | undefined; traceId?: string | undefined; occurredAt?: string },
  ): Promise<EventRecord>;
}

export function resolveStalkerDeps(deps: StalkerDeps): ResolvedStalkerDeps {
  return {
    db: deps.db,
    repo: deps.repo ?? createStalkerRepo(),
    eventLog: deps.eventLog,
    canEditProject: deps.canEditProject,
    listEditableProjectIds: deps.listEditableProjectIds,
    isProjectAdmin: deps.isProjectAdmin,
    listAdministeredProjectIds: deps.listAdministeredProjectIds ?? (async () => []),
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? (() => new Date()),
    tuning: { ...DEFAULT_STALKER_TUNING, ...deps.tuning },
  };
}

const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

export function createStalkerContext(deps: ResolvedStalkerDeps): StalkerContext {
  return {
    deps,
    now: deps.now,
    async emit(tx, type, payload, options) {
      const schema = PAYLOAD_SCHEMAS[type];
      if (schema !== undefined && !schema.safeParse(payload).success) {
        throw new Error(`事件 ${type} 的 payload 不合严格形状`);
      }
      return deps.eventLog.emit(
        {
          type,
          source: "stalker",
          ...(options?.subject === undefined ? {} : { subject: options.subject }),
          payload,
          occurredAt: options?.occurredAt ?? deps.now().toISOString(),
          ...(options?.traceId === undefined ? {} : { traceId: options.traceId }),
        },
        tx,
      );
    },
  };
}
