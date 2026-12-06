import { TASK_NAME_PATTERN } from "@nexus/sessions";
import { describe, expect, it } from "vitest";
import { rejectionFor } from "./actions.ts";
import { DISPATCH_STEPS, readinessOf, WAITING_FOR_READY } from "./dispatch.ts";
import { validateEnqueue, type EnqueueCore } from "./enqueue.ts";
import type { QueueRepo, TaskRow } from "./repo.ts";
import {
  createQueueContext,
  DEFAULT_TUNING,
  resolveQueueDeps,
  taskName,
  type QueueDeps,
} from "./shared.ts";
import { createFakeClockTimers } from "@nexus/timers";
import { cursorBeforeReply, stoppedCause } from "./waiting.ts";

/**
 * 各常量的缺省值、任务名的生成、就绪判定、动作的状态把关、停了的原因、平台内入参的校验、
 * 上下文的改状态入口（设计 05「验证」的单元那一行）。表驱动，不碰数据库。
 */

describe("各常量的缺省值（设计 05「配置」）", () => {
  it("一拍 10 秒、空闲 15 分钟、冲突 5 轮、派发不成 3 次、合入失败 3 次、关停 10 秒、就绪窗 60 秒加 5 秒、拍内 5 秒", () => {
    expect(DEFAULT_TUNING).toEqual({
      tickMs: 10_000,
      idleMs: 15 * 60_000,
      conflictRounds: 5,
      dispatchFailuresMax: 3,
      mergeFailuresMax: 3,
      shutdownWaitMs: 10_000,
      readyWindowMs: 60_000,
      readyGraceMs: 5_000,
      readyWaitMs: 5_000,
      readyPollMs: 200,
      closedLimit: 50,
      receiptBatch: 50,
    });
  });

  it("构造参数能替换其中几样，没换的照缺省；不给的依赖拨上缺省", () => {
    const deps = resolveQueueDeps({
      db: {} as QueueDeps["db"],
      eventLog: {
        emit: async () => {
          throw new Error("桩");
        },
      },
      canSeeProject: async () => true,
      sessions: {} as QueueDeps["sessions"],
      tuning: { tickMs: 250, idleMs: 60_000 },
    });
    expect(deps.tuning).toMatchObject({ tickMs: 250, idleMs: 60_000, conflictRounds: 5 });
    expect(DEFAULT_TUNING.tickMs).toBe(10_000);
    expect(deps.now()).toBeInstanceOf(Date);
    expect(deps.log.error({ a: 1 }, "缺省的日志器不抛")).toBeUndefined();
    expect(deps.repo).toBeDefined();
  });
});

describe("任务名的生成（设计 05「派发」的备名）", () => {
  it("task- 加编号的前 12 位十六进制加尝试次数，合会话模块的任务名规则，最长 21 个字符", () => {
    const id = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
    expect(taskName(id, 1)).toBe("task-3f2504e04f89-1");
    expect(taskName(id, 12)).toBe("task-3f2504e04f89-12");
    expect(taskName(id, 999)).toHaveLength(21);
    expect(taskName(id, 999)).toMatch(TASK_NAME_PATTERN);
    expect(taskName(id, 1)).toMatch(TASK_NAME_PATTERN);
    // 换了尝试次数名字就不同：人工重试的新沙盒不会撞上留在场上的旧沙盒。
    expect(taskName(id, 2)).not.toBe(taskName(id, 1));
  });
});

describe("就绪判定 readinessOf（设计 05「派发」的后两行）", () => {
  const start = new Date("2026-11-29T00:00:00.000Z");
  const tuning = { readyWindowMs: 60_000, readyGraceMs: 5_000 };
  const session = (
    status: "stopped" | "starting" | "running",
    lastExitReason: string | null = null,
    sandbox: { discardedAt: Date | null; mergedAt: Date | null } = {
      discardedAt: null,
      mergedAt: null,
    },
  ) =>
    ({
      sandbox,
      session: {
        status,
        working: false,
        lastSeq: 1,
        lastExitReason,
        lastHumanEntry: null,
        lastAgentEntrySeq: 0,
      },
      lastReceiptSeq: 0,
    }) as never;

  it("就绪是 ready；停了看退出原因；还在拉起看过没过就绪窗", () => {
    expect(readinessOf(session("running"), start, start, tuning)).toEqual({ kind: "ready" });
    expect(readinessOf(session("stopped", "start_timeout"), start, start, tuning)).toEqual({
      kind: "failed",
      reason: DISPATCH_STEPS.notReadyIn60s,
    });
    expect(readinessOf(session("stopped", "exited"), start, start, tuning)).toEqual({
      kind: "failed",
      reason: DISPATCH_STEPS.agentNotUp,
    });
    expect(
      readinessOf(session("starting"), start, new Date(start.getTime() + 64_999), tuning),
    ).toEqual({
      kind: "pending",
    });
    expect(
      readinessOf(session("starting"), start, new Date(start.getTime() + 65_001), tuning),
    ).toEqual({
      kind: "failed",
      reason: DISPATCH_STEPS.notReadyIn60s,
    });
    expect(WAITING_FOR_READY).toBe("等代理就绪");
  });

  it("沙盒读不出来、已被废弃、已被合入：用不了了（gone），排在就绪之前——哪怕会话显是在跑", () => {
    // T-0041（审查 D-01、D-02）：读不出沙盒过去记成「任务说明没有投进去」，和真的没投进去混在一起；
    // 现在它是单独一种结局——记一次没派成、清掉沙盒编号，下一拍重新建。
    const gone = { kind: "gone", reason: DISPATCH_STEPS.sandboxGone };
    expect(readinessOf(undefined, start, start, tuning)).toEqual(gone);
    expect(
      readinessOf(
        session("stopped", "platform", { discardedAt: start, mergedAt: null }),
        start,
        start,
        tuning,
      ),
    ).toEqual(gone);
    expect(
      readinessOf(
        session("running", null, { discardedAt: null, mergedAt: start }),
        start,
        start,
        tuning,
      ),
    ).toEqual(gone);
    expect(
      readinessOf(
        {
          sandbox: { discardedAt: null, mergedAt: null },
          session: undefined,
          lastReceiptSeq: 0,
        } as never,
        start,
        start,
        tuning,
      ),
    ).toEqual(gone);
    // 在役的沙盒照旧看会话：上面那几种之外，废弃与合入的时刻都是空才走到会话的判定。
    expect(readinessOf(session("running"), start, start, tuning)).toEqual({ kind: "ready" });
  });
});

describe("动作的状态把关 rejectionFor（设计 05「契约」的表）", () => {
  const ALL = ["queued", "running", "waiting", "done", "failed", "canceled"] as const;
  const CLOSED: ReadonlyArray<(typeof ALL)[number]> = ["done", "failed", "canceled"];

  it("取消：没收场的话都做得，收场的回 queue_task_closed", () => {
    for (const status of ALL) {
      expect(rejectionFor("cancel", status), status).toBe(
        CLOSED.includes(status) ? "task_closed" : undefined,
      );
    }
  });

  it("置顶：只对排队的；在跑或等人 queue_not_queued，已收场 queue_task_closed", () => {
    expect(rejectionFor("pin", "queued")).toBeUndefined();
    expect(rejectionFor("pin", "running")).toBe("not_queued");
    expect(rejectionFor("pin", "waiting")).toBe("not_queued");
    expect(rejectionFor("pin", "done")).toBe("task_closed");
    expect(rejectionFor("pin", "failed")).toBe("task_closed");
  });

  it("继续：只对等人的；排队或在跑 queue_not_waiting，已收场 queue_task_closed", () => {
    expect(rejectionFor("resume", "waiting")).toBeUndefined();
    expect(rejectionFor("resume", "queued")).toBe("not_waiting");
    expect(rejectionFor("resume", "running")).toBe("not_waiting");
    expect(rejectionFor("resume", "done")).toBe("task_closed");
  });

  it("重试：只对失败和已取消；别的都是 queue_not_retryable，已完成的也是它", () => {
    expect(rejectionFor("retry", "failed")).toBeUndefined();
    expect(rejectionFor("retry", "canceled")).toBeUndefined();
    for (const status of ["queued", "running", "waiting", "done"] as const) {
      expect(rejectionFor("retry", status), status).toBe("not_retryable");
    }
  });
});

describe("会话停了的原因（规格 Q-29、Q-30）", () => {
  it("自己退出 exited；被人停或被平台收 stopped、原因含「被停」；平台重启 restart、原因含「重启」；启动超时按被停记", () => {
    expect(stoppedCause("exited")).toEqual({
      cause: "exited",
      reason: "代理自己退出了，活没有做完",
    });
    expect(stoppedCause("person").reason).toContain("被停");
    expect(stoppedCause("platform").cause).toBe("stopped");
    expect(stoppedCause("platform_restart")).toMatchObject({ cause: "restart" });
    expect(stoppedCause("platform_restart").reason).toContain("重启");
    expect(stoppedCause("start_timeout")).toMatchObject({ cause: "stopped" });
    expect(stoppedCause("start_timeout").reason).toContain("没有起来");
    expect(stoppedCause(null).cause).toBe("stopped");
  });
});

describe("游标定在那句回话之后（规格 Q-33）", () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 29, 0, minutes));
  const receipt = (seq: number, minutes: number) => ({ seq, at: at(minutes) });

  it("取不晚于那句回话的最后一份；一份都没有回 undefined", () => {
    const receipts = [receipt(3, 1), receipt(5, 2), receipt(9, 4)];
    expect(cursorBeforeReply(receipts, at(2))).toBe(5);
    expect(cursorBeforeReply(receipts, at(3))).toBe(5);
    expect(cursorBeforeReply(receipts, at(10))).toBe(9);
    expect(cursorBeforeReply(receipts, at(0))).toBeUndefined();
    expect(cursorBeforeReply([], at(5))).toBeUndefined();
  });
});

describe("平台内那扇门的入参校验（规格 Q-10、Q-11）", () => {
  const ok: EnqueueCore = {
    projectId: "p",
    text: "把登录页改一下",
    priority: "low",
    source: "feedback",
  };

  it("合格的放行；优先级必须是三档之一，必须给", () => {
    expect(validateEnqueue(ok)).toBeUndefined();
    expect(validateEnqueue({ ...ok, priority: "urgent" })).toContain("优先级");
    expect(validateEnqueue({ ...ok, priority: undefined as never })).toContain("优先级");
  });

  it("来源是模块名：小写字母、数字、短横线；不许自称 api", () => {
    expect(validateEnqueue({ ...ok, source: "api" })).toContain("api");
    expect(validateEnqueue({ ...ok, source: "Feedback" })).toContain("模块名");
    expect(validateEnqueue({ ...ok, source: "feedback.pool" })).toContain("模块名");
    expect(validateEnqueue({ ...ok, source: "feedback-pool" })).toBeUndefined();
  });

  it("任务说明 1 到 20000 个码点、去掉首尾空白后不为空；判重键 1 到 128；触发人是编号", () => {
    expect(validateEnqueue({ ...ok, text: "   " })).toContain("任务说明");
    expect(validateEnqueue({ ...ok, text: "  好  " })).toBeUndefined();
    expect(validateEnqueue({ ...ok, text: "字".repeat(20_000) })).toBeUndefined();
    expect(validateEnqueue({ ...ok, text: "字".repeat(20_001) })).toContain("任务说明");
    // 一个四字节字符算一个码点。
    expect(validateEnqueue({ ...ok, text: "𠀋".repeat(20_000) })).toBeUndefined();
    expect(validateEnqueue({ ...ok, dedupeKey: "" })).toContain("判重键");
    expect(validateEnqueue({ ...ok, dedupeKey: "k".repeat(128) })).toBeUndefined();
    expect(validateEnqueue({ ...ok, dedupeKey: "k".repeat(129) })).toContain("判重键");
    expect(validateEnqueue({ ...ok, createdById: "not-a-uuid" })).toContain("账号的编号");
    expect(validateEnqueue({ ...ok, createdById: null })).toBeUndefined();
    expect(validateEnqueue({ ...ok, text: "a\u0000b" })).toContain("空字符");
    expect(validateEnqueue({ ...ok, text: "\u0000" })).toContain("空字符");
    expect(validateEnqueue({ ...ok, dedupeKey: "k\u00001" })).toContain("空字符");
  });
});

const U1 = "00000000-0000-4000-8000-000000000001";
const U2 = "00000000-0000-4000-8000-000000000002";
const U3 = "00000000-0000-4000-8000-000000000003";

describe("上下文的改状态入口（规格 Q-13）", () => {
  const T0 = new Date("2026-11-29T00:00:00.000Z");
  const doneRow: TaskRow = {
    id: "t1",
    projectId: "p",
    text: "x",
    priority: "normal",
    pinnedAt: null,
    status: "done",
    reason: "",
    createdById: null,
    source: "api",
    dedupeKey: null,
    attempt: 1,
    sandboxId: null,
    mergeCommit: null,
    createdAt: T0,
    enqueueSeq: 1,
    dispatchedAt: T0,
    finishedAt: T0,
    dispatchStartedAt: T0,
    dispatchFailures: 0,
    idleSince: null,
    receiptSeq: 0,
    conflictRounds: 0,
    mergeFailures: 0,
    waitingSeq: null,
    waitingReceiptSeq: null,
    disposeSandboxId: null,
    disposedAt: null,
  };

  it("表外迁移在用例层先挡：抛，不碰仓储；状态不动的记账放行，交仓储核对现状", async () => {
    const calls: string[] = [];
    const repo: QueueRepo = {
      insert: async () => {
        throw new Error("桩");
      },
      findById: async () => undefined,
      findOpenByDedupeKey: async () => undefined,
      listOpenOfProject: async () => [],
      countOpenOfProject: async () => 0,
      listClosedOfProject: async () => [],
      listForTick: async () => [],
      listInStatus: async () => [],
      projectsWithOpenWork: async () => [],
      hasOpenWork: async () => false,
      transition: async (_ex, id) => {
        calls.push(id);
        return undefined;
      },
    };
    const ctx = createQueueContext(
      resolveQueueDeps({
        db: {} as QueueDeps["db"],
        eventLog: {
          emit: async () => {
            throw new Error("桩");
          },
        },
        canSeeProject: async () => true,
        sessions: {} as QueueDeps["sessions"],
        timers: createFakeClockTimers().timers,
        repo,
      }),
    );
    // 已完成 → 排队：表里没有这条路（已收场的不改，只有重试那条，走的是用例而不是这里）。
    await expect(ctx.transition({} as never, doneRow, { status: "queued" })).rejects.toThrow(
      /Q-13/,
    );
    expect(calls).toEqual([]);
    await ctx.transition({} as never, doneRow, { disposedAt: T0 });
    expect(calls).toEqual(["t1"]);
  });

  it("发事件先过形状：多一个键当场抛，不碰事件日志", async () => {
    const emitted: string[] = [];
    const ctx = createQueueContext(
      resolveQueueDeps({
        db: {} as QueueDeps["db"],
        eventLog: {
          emit: async (input) => {
            emitted.push(input.type);
            return {} as never;
          },
        },
        canSeeProject: async () => true,
        sessions: {} as QueueDeps["sessions"],
        timers: createFakeClockTimers().timers,
      }),
    );
    const tx = {} as never;
    const pinned = { taskId: U1, projectId: U2, actorId: U3 };
    await expect(
      ctx.emit(tx, "queue.task.pinned", U1, { ...pinned, text: "多出来的" }, undefined),
    ).rejects.toThrow(/不合形状/);
    expect(emitted).toEqual([]);
    await ctx.emit(tx, "queue.task.pinned", U1, pinned, "req-1");
    expect(emitted).toEqual(["queue.task.pinned"]);
  });
});
