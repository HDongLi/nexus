import type { Db, Tx } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import { createRealTimers } from "@nexus/timers";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PreviewDeclaration } from "./declaration.ts";
import { createPortPool } from "./ports.ts";
import type { PreviewInstanceRecord, PreviewRelayRepo } from "./repo.ts";
import {
  createPreviewRelayContext,
  DEFAULT_TUNING,
  type PreviewLaunchedProcess,
} from "./shared.ts";
import { createPreviewSupervisor } from "./supervisor.ts";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const ACTOR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const declOf = (start: string): PreviewDeclaration => ({
  source: "preview",
  start,
  build: undefined,
  healthPath: "/api/health",
  readyTimeoutSeconds: undefined,
});

function makeEventRecorder(): { events: string[]; eventLog: Pick<EventLog, "emit"> } {
  const events: string[] = [];
  const eventLog: Pick<EventLog, "emit"> = {
    emit: (async (ev) => {
      events.push(ev.type);
      return {};
    }) as Pick<EventLog, "emit">["emit"],
  };
  return { events, eventLog };
}

function makeInMemoryRepo(hooks?: { onMarkFailed?: () => Promise<void> }): {
  repo: PreviewRelayRepo;
  rows: Map<string, PreviewInstanceRecord>;
  db: Db;
} {
  const rows = new Map<string, PreviewInstanceRecord>();
  const fakeDb = {
    transaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => fn({} as Tx),
  } as unknown as Db;

  const repo: PreviewRelayRepo = {
    async findByProjectId(_ex, projectId) {
      return rows.get(projectId);
    },
    async listByProjectIds(_ex, projectIds) {
      return projectIds.flatMap((id) => {
        const row = rows.get(id);
        return row === undefined ? [] : [row];
      });
    },
    async listInStatuses(_ex, statuses) {
      const set = new Set<string>(statuses);
      return [...rows.values()].filter((row) => set.has(row.status));
    },
    async countActive() {
      let n = 0;
      for (const row of rows.values()) {
        if (row.status === "starting" || row.status === "running") n += 1;
      }
      return n;
    },
    async listAllocatedPorts() {
      return [...rows.values()].flatMap((row) => (row.port === null ? [] : [row.port]));
    },
    async upsertStarting(_ex, input) {
      const rec: PreviewInstanceRecord = {
        projectId: input.projectId,
        status: "starting",
        phase: "extracting",
        targetKind: input.targetKind,
        sandboxId: input.sandboxId,
        targetRef: input.targetRef,
        runningCommit: "",
        latestCommit: input.commit,
        port: input.port,
        startedById: input.startedById,
        startedAt: null,
        stoppedAt: null,
        lastActiveAt: null,
        failureReason: "",
        stopReason: "",
        updatedAt: input.now,
      };
      rows.set(input.projectId, rec);
      return rec;
    },
    async updatePhase(_ex, projectId, phase, now) {
      const cur = rows.get(projectId);
      if (cur !== undefined) rows.set(projectId, { ...cur, phase, updatedAt: now });
    },
    async markRunning(_ex, projectId, input) {
      const cur = rows.get(projectId);
      if (cur === undefined) return undefined;
      const next: PreviewInstanceRecord = {
        ...cur,
        status: "running",
        phase: "healthy",
        runningCommit: input.commit,
        startedAt: input.startedAt,
        stoppedAt: null,
        lastActiveAt: input.lastActiveAt,
        failureReason: "",
        stopReason: "",
        updatedAt: input.updatedAt,
      };
      rows.set(projectId, next);
      return next;
    },
    async markStopping(_ex, projectId, now) {
      const cur = rows.get(projectId);
      if (cur !== undefined) {
        rows.set(projectId, { ...cur, status: "stopping", phase: "stopping", updatedAt: now });
      }
    },
    async markStopped(_ex, projectId, input) {
      const cur = rows.get(projectId);
      if (cur === undefined) return undefined;
      const next: PreviewInstanceRecord = {
        ...cur,
        status: "stopped",
        phase: "idle",
        port: null,
        stoppedAt: input.stoppedAt,
        stopReason: input.stopReason,
        updatedAt: input.updatedAt,
      };
      rows.set(projectId, next);
      return next;
    },
    async markFailed(_ex, projectId, input) {
      await hooks?.onMarkFailed?.();
      const cur = rows.get(projectId);
      if (cur === undefined) return undefined;
      const next: PreviewInstanceRecord = {
        ...cur,
        status: "failed",
        phase: input.phase,
        port: null,
        stoppedAt: input.stoppedAt,
        failureReason: input.failureReason,
        updatedAt: input.updatedAt,
      };
      rows.set(projectId, next);
      return next;
    },
    async updateLatestCommit(_ex, projectId, latestCommit, now) {
      const cur = rows.get(projectId);
      if (cur === undefined) return undefined;
      const next = { ...cur, latestCommit, updatedAt: now };
      rows.set(projectId, next);
      return next;
    },
    async touchLastActive(_ex, projectId, now) {
      const cur = rows.get(projectId);
      if (cur !== undefined) rows.set(projectId, { ...cur, lastActiveAt: now, updatedAt: now });
    },
  };
  return { repo, rows, db: fakeDb };
}

describe("预览监管器原地异步重启与终态互斥（PR-07、PR-08、PR-09，2026-12-10）", () => {
  let rootDir = "";

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "nexus-preview-sup-unit-"));
  });

  afterEach(async () => {
    if (rootDir !== "") await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("满载 1 槽 1 端口下 restart ≤ 200ms 立回 started、原地保住槽位防抢占，且等旧进程 done 后才起新进程", async () => {
    const { events, eventLog } = makeEventRecorder();
    const { repo, rows, db } = makeInMemoryRepo();
    const portPool = createPortPool({ portMin: 19180, portMax: 19180, probe: async () => true });

    let releaseOldStop!: () => void;
    const oldStopGate = new Promise<void>((resolve) => {
      releaseOldStop = resolve;
    });
    const launchedOrder: string[] = [];

    const ctx = createPreviewRelayContext({
      db,
      eventLog,
      previewRoot: join(rootDir, "previews"),
      projectsRoot: join(rootDir, "projects"),
      dataDir: rootDir,
      git: (async () => "") as never,
      repoPathOf: (id) => join(rootDir, id),
      projects: {
        list: async () => [],
        canSee: async () => true,
        slugOf: async () => "p1",
        bySlug: async () => ({ id: P1 }),
      },
      sandboxSnapshot: async () => undefined,
      authenticateSession: async () => undefined,
      sessionCookieName: "nexus_session",
      originAllowed: () => true,
      publicOrigin: undefined,
      timers: createRealTimers(),
      repo,
      portPool,
      extractWorkspace: async ({ branch }) => {
        launchedOrder.push(`extract:${branch}`);
      },
      launcher: async (spec): Promise<PreviewLaunchedProcess> => {
        launchedOrder.push(`spawn:${spec.command}`);
        let resolveExit!: (v: { code: number | null; signal: string | null }) => void;
        const exited = new Promise<{ code: number | null; signal: string | null }>((r) => {
          resolveExit = r;
        });
        const isFirst = spec.command === "cmd-v1";
        return {
          pid: isFirst ? 1001 : 1002,
          exited,
          flushLog: async () => undefined,
          async stop() {
            if (isFirst) await oldStopGate;
            resolveExit({ code: 0, signal: "SIGTERM" });
          },
        };
      },
      healthProbe: async () => true,
      tuning: { ...DEFAULT_TUNING, maxInstances: 1, healthPollIntervalMs: 10 },
      log: { warn: () => undefined, error: () => undefined },
      now: () => new Date(),
    });

    const sup = createPreviewSupervisor(ctx);
    const baseReq = {
      projectId: P1,
      slug: "p1",
      targetKind: "branch" as const,
      sandboxId: null,
      targetRef: "main",
      actorId: ACTOR,
    };
    const first = await sup.launch({
      ...baseReq,
      commit: "11111111",
      declaration: declOf("cmd-v1"),
      cause: "start",
      traceId: "t1",
    });
    expect(first.kind).toBe("started");

    while (rows.get(P1)?.status !== "running") {
      await new Promise((r) => setTimeout(r, 10));
    }

    // 旧进程卡在 oldStopGate 未退出时：发起 P1 restart 并同时发起 P2 start 抢槽
    const t0 = performance.now();
    const [restarted, contender] = await Promise.all([
      sup.launch({
        ...baseReq,
        commit: "22222222",
        declaration: declOf("cmd-v2"),
        cause: "restart",
        traceId: "t2",
      }),
      sup.launch({
        ...baseReq,
        projectId: P2,
        slug: "p2",
        commit: "33333333",
        declaration: declOf("cmd-p2"),
        cause: "start",
        traceId: "t3",
      }),
    ]);
    const restartLatencyMs = performance.now() - t0;

    expect(restarted.kind).toBe("started");
    expect(restartLatencyMs).toBeLessThan(200);
    expect(contender).toEqual({ kind: "capacity_reached" });

    // 旧进程尚未落定前，新一代抽码与拉起绝不提前执行
    await new Promise((r) => setTimeout(r, 30));
    expect(launchedOrder).toEqual(["extract:11111111", "spawn:cmd-v1"]);

    // 放行旧进程落定出册 -> 新一代管线在原端口 19180 启动就绪
    releaseOldStop();
    while (rows.get(P1)?.status !== "running" || rows.get(P1)?.runningCommit !== "22222222") {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(launchedOrder).toEqual([
      "extract:11111111",
      "spawn:cmd-v1",
      "extract:22222222",
      "spawn:cmd-v2",
    ]);
    expect(sup.getActiveTarget(P1)?.port).toBe(19180);
    expect(events).toEqual([
      "preview-relay.instance.starting",
      "preview-relay.instance.started",
      "preview-relay.instance.stopped",
      "preview-relay.instance.starting",
      "preview-relay.instance.started",
    ]);

    await sup.shutdown();
    expect(portPool.reservedCount()).toBe(0);
  });

  it("onFailed 慢写库期间并发调 stop：严格串行不双写终态、不漏放端口（PR-08）", async () => {
    let enterFailed!: () => void;
    let releaseFailed!: () => void;
    const enteredFailed = new Promise<void>((r) => {
      enterFailed = r;
    });
    const failedGate = new Promise<void>((r) => {
      releaseFailed = r;
    });

    const { events, eventLog } = makeEventRecorder();
    const { repo, rows, db } = makeInMemoryRepo({
      async onMarkFailed() {
        enterFailed();
        await failedGate;
      },
    });
    const portPool = createPortPool({ portMin: 19190, portMax: 19191, probe: async () => true });

    const sup = createPreviewSupervisor(
      createPreviewRelayContext({
        db,
        eventLog,
        previewRoot: join(rootDir, "previews"),
        projectsRoot: join(rootDir, "projects"),
        dataDir: rootDir,
        git: (async () => "") as never,
        repoPathOf: (id) => join(rootDir, id),
        projects: {
          list: async () => [],
          canSee: async () => true,
          slugOf: async () => "p1",
          bySlug: async () => ({ id: P1 }),
        },
        sandboxSnapshot: async () => undefined,
        authenticateSession: async () => undefined,
        sessionCookieName: "nexus_session",
        originAllowed: () => true,
        publicOrigin: undefined,
        timers: createRealTimers(),
        repo,
        portPool,
        extractWorkspace: async () => {
          throw new Error("archive boom");
        },
        launcher: async () => {
          throw new Error("unreachable");
        },
        healthProbe: async () => false,
        tuning: DEFAULT_TUNING,
        log: { warn: () => undefined, error: () => undefined },
        now: () => new Date(),
      }),
    );
    await sup.launch({
      projectId: P1,
      slug: "p1",
      targetKind: "branch",
      sandboxId: null,
      targetRef: "main",
      commit: "11111111",
      declaration: declOf("cmd"),
      actorId: ACTOR,
      cause: "start",
      traceId: "t-fail",
    });

    await enteredFailed;
    const stopPromise = sup.stop(P1, "p1", "manual", ACTOR, "t-stop");
    await new Promise((r) => setTimeout(r, 20));
    releaseFailed();

    const stopRes = await stopPromise;
    expect(stopRes.kind).toBe("stopped");
    if (stopRes.kind === "stopped") expect(stopRes.row?.status).toBe("failed");
    expect(rows.get(P1)?.status).toBe("failed");
    expect(events).toEqual(["preview-relay.instance.starting", "preview-relay.instance.failed"]);
    expect(portPool.reservedCount()).toBe(0);
    await sup.shutdown();
  });
});
