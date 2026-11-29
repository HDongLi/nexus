import { describe, expect, it } from "vitest";
import { NETWORK_FAILURE } from "./failure.ts";
import {
  blockedReceiptOf,
  DEDUPE_KEY_MAX_CODEPOINTS,
  fetchProjectReceipts,
  inspectionHitsLine,
  isOpenTask,
  offersMerge,
  queueGate,
  sandboxOf,
  splitTasks,
  TASK_TEXT_MAX_CODEPOINTS,
  taskActions,
  taskMoments,
  taskStatusInfo,
  taskTextIsLong,
  upsertTask,
  type QueueTask,
  type Receipt,
} from "./queue.ts";
import type { Sandbox } from "./sessions.ts";

const PROJECT = "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
const OTHER_PROJECT = "9a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";

const task = (patch: Partial<QueueTask> = {}): QueueTask => ({
  id: "0f0a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
  projectId: PROJECT,
  text: "把登录页的标题改成蓝色",
  priority: "normal",
  pinnedAt: null,
  status: "queued",
  reason: "",
  createdById: null,
  source: "api",
  dedupeKey: "",
  attempt: 1,
  sandboxId: "",
  mergeCommit: "",
  createdAt: "2026-11-29T10:00:00Z",
  dispatchedAt: null,
  finishedAt: null,
  ...patch,
});

const SESSION = "2a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
const BOX_A = "3a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
const BOX_B = "4a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";

const receipt = (seq: number, patch: Partial<Receipt> = {}): Receipt => ({
  seq,
  sessionId: SESSION,
  projectId: PROJECT,
  sandboxId: BOX_A,
  audience: "user",
  status: "blocked",
  report: "受阻，需要人裁决。",
  asks: [{ title: "下一步怎么走", options: ["按原计划继续", "换个思路重来"], key: "next" }],
  emits: [],
  text: null,
  at: `2026-11-29T10:0${String(seq)}:00Z`,
  ...patch,
});

const box = (id: string, patch: Partial<Sandbox> = {}): Sandbox => ({
  id,
  projectId: PROJECT,
  task: `task-${id.slice(0, 4)}`,
  branch: `nexus-task/task-${id.slice(0, 4)}`,
  sessionId: SESSION,
  state: "idle",
  ahead: 0,
  behind: 0,
  dirty: false,
  baseCommit: "0123456789abcdef0123456789abcdef01234567",
  mergeCommit: null,
  createdById: null,
  createdAt: "2026-11-29T10:00:00Z",
  mergedAt: null,
  lastConflictAt: null,
  ...patch,
});

const ids = (tasks: readonly QueueTask[]): string[] => tasks.map((row) => row.id);

describe("状态的词面（六个状态，规格 Q-13）", () => {
  it("排队灰、在跑琥珀、等人红、完成绿、失败红、已取消灰", () => {
    expect(taskStatusInfo("queued")).toEqual({ tone: "neutral", label: "排队" });
    expect(taskStatusInfo("running")).toEqual({ tone: "warn", label: "在跑" });
    expect(taskStatusInfo("waiting")).toEqual({ tone: "fail", label: "等人" });
    expect(taskStatusInfo("done")).toEqual({ tone: "ok", label: "完成" });
    expect(taskStatusInfo("failed")).toEqual({ tone: "fail", label: "失败" });
    expect(taskStatusInfo("canceled")).toEqual({ tone: "neutral", label: "已取消" });
  });

  it("在途是排队、在跑、等人三种；收场的三种不算", () => {
    expect(isOpenTask(task({ status: "queued" }))).toBe(true);
    expect(isOpenTask(task({ status: "running" }))).toBe(true);
    expect(isOpenTask(task({ status: "waiting" }))).toBe(true);
    expect(isOpenTask(task({ status: "done" }))).toBe(false);
    expect(isOpenTask(task({ status: "failed" }))).toBe(false);
    expect(isOpenTask(task({ status: "canceled" }))).toBe(false);
  });
});

describe("清单分成两块，次序不动（后端排，规格 Q-16）", () => {
  const a = task({ id: "a0000000-0000-4000-8000-000000000001", status: "queued" });
  const b = task({ id: "b0000000-0000-4000-8000-000000000002", status: "queued" });
  const c = task({ id: "c0000000-0000-4000-8000-000000000003", status: "running" });
  const d = task({ id: "d0000000-0000-4000-8000-000000000004", status: "waiting" });
  const e = task({ id: "e0000000-0000-4000-8000-000000000005", status: "done" });
  const f = task({ id: "f0000000-0000-4000-8000-000000000006", status: "canceled" });

  it("按状态挑进两块，块内的先后就是清单给的先后，页面不排", () => {
    // 故意给一个不是按时间、也不是按优先级的次序：页面照抄。
    const { open, finished } = splitTasks([b, d, a, c, f, e]);
    expect(ids(open)).toEqual([b.id, d.id, a.id, c.id]);
    expect(ids(finished)).toEqual([f.id, e.id]);
  });

  it("动作带回的那条原位换掉，别的行一动不动", () => {
    const pinned = a;
    const next = upsertTask([a, b, c, e], { ...pinned, pinnedAt: "2026-11-29T10:09:00Z" });
    expect(ids(next)).toEqual([a.id, b.id, c.id, e.id]);
    expect(next[0]?.pinnedAt).toBe("2026-11-29T10:09:00Z");
    // 在跑的那条收了场：还是原位（它落到哪一块由状态定，不靠挪位置）。
    const closed = upsertTask(next, { ...c, status: "done", mergeCommit: "ab" });
    expect(ids(closed)).toEqual([a.id, b.id, c.id, e.id]);
    expect(splitTasks(closed).finished.map((row) => row.id)).toEqual([c.id, e.id]);
  });

  it("入队带回的新任务接在排队那一段的末尾，不插到在跑、等人的前面", () => {
    const fresh = task({ id: "90000000-0000-4000-8000-000000000009" });
    expect(ids(upsertTask([a, b, c, d, e], fresh))).toEqual([
      a.id,
      b.id,
      fresh.id,
      c.id,
      d.id,
      e.id,
    ]);
    expect(ids(upsertTask([c, d, e], fresh))).toEqual([fresh.id, c.id, d.id, e.id]);
    expect(ids(upsertTask([a, b], fresh))).toEqual([a.id, b.id, fresh.id]);
    expect(ids(upsertTask([], fresh))).toEqual([fresh.id]);
  });
});

describe("一行里的几样", () => {
  it("时间：入队必有，置顶、派发、收场有才列", () => {
    expect(taskMoments(task()).map((moment) => moment.label)).toEqual(["入队"]);
    expect(
      taskMoments(
        task({
          pinnedAt: "2026-11-29T10:01:00Z",
          dispatchedAt: "2026-11-29T10:02:00Z",
          finishedAt: "2026-11-29T10:03:00Z",
        }),
      ).map((moment) => moment.label),
    ).toEqual(["入队", "置顶", "派发", "收场"]);
  });

  it("说明过了两行、或者一行长过一屏才折叠", () => {
    expect(taskTextIsLong("一句话")).toBe(false);
    expect(taskTextIsLong("两\n行")).toBe(false);
    expect(taskTextIsLong("三\n行\n了")).toBe(true);
    expect(taskTextIsLong("长".repeat(120))).toBe(false);
    expect(taskTextIsLong("长".repeat(121))).toBe(true);
    // 按码点数，四字节字符算一个。
    expect(taskTextIsLong("🛰".repeat(121))).toBe(true);
  });

  it("命中的类型和次数：一行说完", () => {
    expect(
      inspectionHitsLine([
        { type: "github-token", count: 1 },
        { type: "jwt", count: 2 },
      ]),
    ).toBe("github-token × 1、jwt × 2");
    expect(inspectionHitsLine([])).toBe("");
  });
});

describe("哪个状态给哪些操作，合入只在分支上有提交时给（规格 Q-57、Q-58）", () => {
  it.each([
    ["queued", ["pin", "cancel"]],
    ["running", ["cancel"]],
    ["failed", ["retry"]],
    ["canceled", ["retry"]],
    ["done", []],
  ] as const)("%s → %j", (status, actions) => {
    expect(taskActions(task({ status }), 3)).toEqual(actions);
  });

  it("等人：继续、取消总是有；合入要看 ahead", () => {
    const waiting = task({ status: "waiting", sandboxId: BOX_A });
    expect(taskActions(waiting, 2)).toEqual(["resume", "merge", "cancel"]);
    expect(taskActions(waiting, 1)).toEqual(["resume", "merge", "cancel"]);
    expect(taskActions(waiting, 0)).toEqual(["resume", "cancel"]);
    // 算不出来（null）、清单还没到（undefined）：不给合入，不说谎。
    expect(taskActions(waiting, null)).toEqual(["resume", "cancel"]);
    expect(taskActions(waiting, undefined)).toEqual(["resume", "cancel"]);
    expect(offersMerge(null)).toBe(false);
    expect(offersMerge(undefined)).toBe(false);
    expect(offersMerge(0)).toBe(false);
    expect(offersMerge(1)).toBe(true);
  });
});

describe("要人裁决的事：取这个沙盒最新的一份受阻回执（规格 Q-57）", () => {
  const receipts = [
    receipt(1, { status: "done", report: "任务做完" }),
    receipt(2, { sandboxId: BOX_B, report: "别的沙盒受阻" }),
    receipt(3, { report: "第一次受阻" }),
    receipt(4, { status: "failed", report: "失败" }),
    receipt(5, { report: "第二次受阻", asks: [] }),
    // 沙盒编号全平台唯一：别的工程的回执不可能挂着这个沙盒，但清单是全平台的，照样混在一起发过来。
    receipt(6, {
      projectId: OTHER_PROJECT,
      sandboxId: "5a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
      report: "别的工程",
    }),
  ];

  it("只认这个沙盒的、状态是 blocked 的，取序号最大的那份", () => {
    const found = blockedReceiptOf(BOX_A, receipts);
    expect(found?.seq).toBe(5);
    expect(found?.report).toBe("第二次受阻");
    expect(blockedReceiptOf(BOX_B, receipts)?.seq).toBe(2);
  });

  it("没有沙盒、清单没取到、没有受阻回执：都回 undefined，不编一份", () => {
    expect(blockedReceiptOf("", receipts)).toBeUndefined();
    expect(blockedReceiptOf(BOX_A, undefined)).toBeUndefined();
    expect(blockedReceiptOf(BOX_A, [receipt(1, { status: "done" })])).toBeUndefined();
    expect(blockedReceiptOf(BOX_A, [])).toBeUndefined();
  });

  it("沙盒清单里按编号找那个沙盒", () => {
    const boxes = [box(BOX_A, { ahead: 2 }), box(BOX_B)];
    expect(sandboxOf(BOX_A, boxes)?.ahead).toBe(2);
    expect(sandboxOf(BOX_B, boxes)?.id).toBe(BOX_B);
    expect(sandboxOf("", boxes)).toBeUndefined();
    expect(sandboxOf(BOX_A, undefined)).toBeUndefined();
    expect(sandboxOf(BOX_A, [])).toBeUndefined();
  });
});

describe("回执清单翻页（设计 05「页面」：hasMore 就往后翻）", () => {
  const page = (receipts: Receipt[], hasMore: boolean, nextAfter: number) => ({
    ok: true as const,
    data: { receipts, hasMore, nextAfter },
  });

  it("两页并成一份，第二页带着第一页末尾的游标去取", async () => {
    const asked: Array<number | undefined> = [];
    const result = await fetchProjectReceipts(PROJECT, async (after) => {
      asked.push(after);
      return asked.length === 1
        ? page([receipt(1), receipt(2)], true, 2)
        : page([receipt(3)], false, 3);
    });
    expect(result).toEqual({ ok: true, data: [receipt(1), receipt(2), receipt(3)] });
    expect(asked).toEqual([undefined, 2]);
  });

  it("一页就完：不再问第二页", async () => {
    let calls = 0;
    const result = await fetchProjectReceipts(PROJECT, async () => {
      calls += 1;
      return page([receipt(1)], false, 1);
    });
    expect(calls).toBe(1);
    expect(result.ok && result.data.map((row) => row.seq)).toEqual([1]);
  });

  it("任何一页失败：停在那页，失败原样交回，前面取到的不冒充完整的一份", async () => {
    const result = await fetchProjectReceipts(PROJECT, async (after) =>
      after === undefined
        ? page([receipt(1)], true, 1)
        : { ok: false, failure: NETWORK_FAILURE, details: {} },
    );
    expect(result).toEqual({ ok: false, failure: NETWORK_FAILURE, details: {} });
  });

  it("游标不往前走的坏响应：停住，不死循环", async () => {
    let calls = 0;
    const result = await fetchProjectReceipts(PROJECT, async () => {
      calls += 1;
      return page([receipt(1)], true, 1);
    });
    expect(calls).toBe(2);
    expect(result.ok && result.data).toHaveLength(1);
  });
});

describe("队列页的门（看不见回 404，同工程详情的口径，规格 Q-05）", () => {
  const project = {
    id: PROJECT,
    slug: "demo",
    displayName: "演示",
    avatar: "",
    createdById: "7a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
    createdAt: "2026-11-29T09:00:00Z",
    updatedAt: "2026-11-29T09:00:00Z",
    head: {
      commitId: "0123456789abcdef0123456789abcdef01234567",
      committedAt: "2026-11-29T09:00:00Z",
      subject: "初始提交",
    },
  };
  const notFound = {
    ok: false as const,
    failure: { status: 404, code: "not_found", message: "没有这个任务或工程", requestId: "r-1" },
    details: {},
  };

  it("地址不是编号的形状：不等接口，直接当不存在", () => {
    expect(queueGate("demo", undefined)).toEqual({ kind: "missing" });
    expect(queueGate("demo", { ok: true, data: { project } })).toEqual({ kind: "missing" });
  });

  it("还在取是 pending；取到了是 ready，带着工程", () => {
    expect(queueGate(PROJECT, undefined)).toEqual({ kind: "pending" });
    expect(queueGate(PROJECT, { ok: true, data: { project } })).toEqual({
      kind: "ready",
      project,
    });
  });

  it("看不见和不存在是同一个 not_found：同一张「不存在」的卡", () => {
    expect(queueGate(PROJECT, notFound)).toEqual({ kind: "missing" });
  });

  it("别的失败（连不上、5xx）：给翻好的原因，不显示成不存在", () => {
    const gate = queueGate(PROJECT, {
      ok: false,
      failure: NETWORK_FAILURE,
      details: {},
    });
    expect(gate.kind).toBe("failed");
    if (gate.kind === "failed") expect(gate.explanation.title).toBe("连不上服务器");
  });
});

describe("上限（规格 Q-08、Q-12），同服务器的把关", () => {
  it("任务说明两万个码点、判重键一百二十八个码点", () => {
    expect(TASK_TEXT_MAX_CODEPOINTS).toBe(20_000);
    expect(DEDUPE_KEY_MAX_CODEPOINTS).toBe(128);
  });
});
