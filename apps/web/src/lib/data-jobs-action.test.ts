import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import type { Outcome } from "./api.ts";
import { PendingJobs, runJobAction, type JobActionDeps } from "./data-jobs-action.ts";
import {
  dataJobsKeys,
  type DataJob,
  type DataJobAction,
  type DataJobActionOk,
} from "./data-jobs.ts";

/**
 * 一个动作的编排（2026-12-04 T-0090 审查 D-04）：审查把「动作成功后的重取」「动作失败后的重取」各去掉一处，
 * 单元 35 条、端到端 9 条照样全绿——两处逻辑在起作用却没有用例够得着。这里用替身的接口和缓存把它们钉住。
 * 接口是替身（call 想回什么就回什么），缓存是替身（记下写了什么、重取了几次），页面状态是几个回调（记下交回了什么）。
 */
const PROJECT = "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
const JOB = "0f0a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

/** 一条工单，恰好十五个键。 */
const job = (patch: Partial<DataJob> = {}): DataJob => ({
  id: JOB,
  projectId: PROJECT,
  kind: "ingest",
  filename: "订单.xlsx",
  status: "queued",
  size: 3 * 1024,
  declaredBytes: 3 * 1024,
  reason: "",
  params: null,
  createdById: null,
  attempt: 1,
  createdAt: "2026-12-04T10:00:00Z",
  startedAt: null,
  finishedAt: null,
  serverName: "",
  ...patch,
});

const failure = (patch: Partial<ApiFailure>): ApiFailure => ({
  status: 500,
  code: "internal_error",
  message: "",
  requestId: "r-1",
  ...patch,
});

/** 替身的查询缓存：清单一开始是 `seeded`，记下每一次写和每一次重取。 */
function fakeCache(seeded: DataJob[]) {
  let cached: Outcome<{ dataJobs: DataJob[] }> | undefined = {
    ok: true,
    data: { dataJobs: seeded },
  };
  const writes: (Outcome<{ dataJobs: DataJob[] }> | undefined)[] = [];
  const invalidated: string[][] = [];
  return {
    cache: {
      setQueryData: (key: string[], update: (old: typeof cached) => typeof cached) => {
        expect(key).toEqual(dataJobsKeys.list(PROJECT));
        cached = update(cached);
        writes.push(cached);
      },
      invalidateQueries: (filters: { queryKey: string[] }) => {
        invalidated.push(filters.queryKey);
      },
    },
    /** 缓存里此刻的清单（写进去之后的样子）。 */
    rows: (): string[] =>
      cached?.ok ? cached.data.dataJobs.map((row) => `${row.id}:${row.status}`) : [],
    writes,
    invalidated,
  };
}

/** 替身的接口和几个回调（记下交回了什么）。 */
function fakeWorld(result: Outcome<DataJobActionOk>, seeded: DataJob[] = [job()]) {
  const store = fakeCache(seeded);
  const calls: [string, string][] = [];
  const events: string[] = [];
  const deps: JobActionDeps = {
    projectId: PROJECT,
    call: async (jobId, verb) => {
      calls.push([jobId, verb]);
      return result;
    },
    cache: store.cache,
    expire: () => events.push("expire"),
    onSettled: (jobId) => events.push(`settled ${jobId}`),
    onFailed: (jobId, said) => events.push(`failed ${jobId} ${said.title}`),
    onStagingGone: (jobId) => events.push(`stagingGone ${jobId}`),
  };
  return { deps, calls, events, store };
}

describe("动作成功之后（设计 09「页面」的十处第 ⑥ 条）", () => {
  it("带回的那条写进了缓存（不等下一轮）、重取恰被调一次、不记失败", async () => {
    const canceled = job({ status: "canceled" });
    const world = fakeWorld({ ok: true, data: { dataJob: canceled } });
    await runJobAction(world.deps, JOB, "cancel");
    expect(world.calls).toEqual([[JOB, "cancel"]]);
    // 清单里那一条原位换成带回的（已取消），别的行不动；写了恰好一次。
    expect(world.store.rows()).toEqual([`${JOB}:canceled`]);
    expect(world.store.writes).toHaveLength(1);
    // 审查改坏 M1（去掉成功后的重取）：这一行红。
    expect(world.store.invalidated).toEqual([dataJobsKeys.list(PROJECT)]);
    expect(world.events).toEqual([`settled ${JOB}`]);
  });

  it("带回的那条不在清单里（被挤掉了）：接在末尾，照样重取一次", async () => {
    const other = job({ id: "other", status: "running" });
    const world = fakeWorld({ ok: true, data: { dataJob: job({ status: "failed" }) } }, [other]);
    await runJobAction(world.deps, JOB, "retry");
    expect(world.store.rows()).toEqual(["other:running", `${JOB}:failed`]);
    expect(world.store.invalidated).toHaveLength(1);
  });
});

describe("动作失败之后（设计 09「页面」的「失败」：原因常显在那一行下面，带着重取一次）", () => {
  it("翻好的话交回给行、重取恰被调一次、缓存不写", async () => {
    const world = fakeWorld({
      ok: false,
      failure: failure({
        status: 409,
        code: "data_jobs_not_cancellable",
        message: "这条工单已经收场了，不能再取消",
      }),
      details: {},
    });
    await runJobAction(world.deps, JOB, "cancel");
    // 审查改坏 M4（去掉失败后的重取）：这一行红。
    expect(world.store.invalidated).toEqual([dataJobsKeys.list(PROJECT)]);
    expect(world.store.writes).toEqual([]);
    expect(world.store.rows()).toEqual([`${JOB}:queued`]);
    expect(world.events).toEqual([`settled ${JOB}`, `failed ${JOB} 现在取消不了`]);
  });

  it("连不上服务器也算失败：一样记行、一样重取一次", async () => {
    const world = fakeWorld({
      ok: false,
      failure: failure({ status: 0, code: "network_error" }),
      details: {},
    });
    await runJobAction(world.deps, JOB, "retry");
    expect(world.store.invalidated).toHaveLength(1);
    expect(world.events[1]).toBe(`failed ${JOB} 连不上服务器`);
  });
});

describe("重试被拒 data_jobs_staging_gone（规格 DJ-78；审查 D-02，口径 ⑦：只加锁、不记行级失败）", () => {
  it("交回的是加锁、不是行级失败；按钮旁那一句常显，不再多一个红条；重取照旧一次", async () => {
    const world = fakeWorld({
      ok: false,
      failure: failure({ status: 409, code: "data_jobs_staging_gone", message: "" }),
      details: {},
    });
    await runJobAction(world.deps, JOB, "retry");
    expect(world.events).toEqual([`settled ${JOB}`, `stagingGone ${JOB}`]);
    expect(world.events.some((line) => line.startsWith("failed"))).toBe(false);
    expect(world.store.invalidated).toHaveLength(1);
  });
});

describe("会话没了（401）", () => {
  it("只送回登录：不记行、不重取、不写缓存", async () => {
    const world = fakeWorld({
      ok: false,
      failure: failure({ status: 401, code: "auth_required", message: "" }),
      details: {},
    });
    await runJobAction(world.deps, JOB, "cancel");
    expect(world.events).toEqual([`settled ${JOB}`, "expire"]);
    expect(world.store.invalidated).toEqual([]);
    expect(world.store.writes).toEqual([]);
  });
});

/**
 * 两行同时在途（审查 D-03）。按钩子 act 的形状搭一个替身：进在途才发请求、收场只拿掉自己、每回增减把 ids() 交给页面状态
 * （页面按它给行判灰）。接口是替身，每条请求各自压着不回，想放哪条放哪条——演「甲的请求上行慢、乙先收场」。
 */
function actHarness() {
  const pending = new PendingJobs();
  let greyed: ReadonlySet<string> = new Set();
  const inFlight = new Map<string, Promise<void>>();
  const settle = new Map<string, (result: Outcome<DataJobActionOk>) => void>();
  const world = fakeWorld({ ok: true, data: { dataJob: job() } });
  const sent: string[] = [];
  const act = (id: string, action: DataJobAction): boolean => {
    if (!pending.enter(id)) return false;
    greyed = pending.ids();
    inFlight.set(
      id,
      runJobAction(
        {
          ...world.deps,
          call: (jobId) =>
            new Promise((resolve) => {
              sent.push(jobId);
              settle.set(jobId, resolve);
            }),
          onSettled: (jobId) => {
            pending.leave(jobId);
            greyed = pending.ids();
          },
        },
        id,
        action,
      ),
    );
    return true;
  };
  return {
    act,
    sent,
    greyed: (): ReadonlySet<string> => greyed,
    /** 放开压着的那个请求，等编排把收场记完。 */
    settle: async (id: string, status: DataJob["status"]): Promise<void> => {
      settle.get(id)?.({ ok: true, data: { dataJob: job({ id, status }) } });
      await inFlight.get(id);
    },
  };
}

describe("两行同时在途（审查 D-03）：各记各的，一条收场不撤别条的灰", () => {
  it("甲在途时点乙、乙先收场：甲仍灰着；再点甲不发出第二个请求", async () => {
    const h = actHarness();
    const A = "job-a";
    const B = "job-b";
    expect(h.act(A, "cancel")).toBe(true);
    expect(h.act(B, "retry")).toBe(true);
    expect(h.sent).toEqual([A, B]);
    expect([...h.greyed()].sort()).toEqual([A, B]);
    // 乙收场：只拿掉乙。审查改坏（退回只记一个编号）：甲的灰跟着没了，下面两行红。
    await h.settle(B, "queued");
    expect([...h.greyed()]).toEqual([A]);
    // 甲的请求还没回来：再点甲，进不了在途，请求仍是两个。
    expect(h.act(A, "cancel")).toBe(false);
    expect(h.sent).toEqual([A, B]);
    // 甲收场之后才恢复能点。
    await h.settle(A, "canceled");
    expect([...h.greyed()]).toEqual([]);
    expect(h.act(A, "cancel")).toBe(true);
    expect(h.sent).toEqual([A, B, A]);
  });

  it("同一行连点两下只发一个请求", () => {
    const h = actHarness();
    expect(h.act(JOB, "cancel")).toBe(true);
    expect(h.act(JOB, "cancel")).toBe(false);
    expect(h.sent).toEqual([JOB]);
  });
});
