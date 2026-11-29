import { describe, expect, it } from "vitest";
import { NETWORK_FAILURE } from "./failure.ts";
import {
  DEDUPE_KEY_MAX_CODEPOINTS,
  hasRuling,
  inspectionHitsLine,
  isOpenTask,
  offersMerge,
  queueGate,
  RECEIPT_RETRY_MS,
  receiptOfSeq,
  receiptRefetch,
  rulingStateOf,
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
  type ReceiptPage,
} from "./queue.ts";
import type { Sandbox } from "./sessions.ts";

const PROJECT = "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";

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
  waitingReceiptSeq: null,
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

describe("要人裁决的事来自触发等人的那一份回执（规格 Q-25、Q-57；2026-11-30 T-0043，审查 D-03、D-04）", () => {
  const pageOf = (receipts: Receipt[]): ReceiptPage => ({ receipts, nextAfter: 0, hasMore: false });

  it("哪一些等人任务要列：状态是等人、且带着触发等人的回执序号；因别的原因等人的、已不在等人的不列", () => {
    expect(hasRuling(task({ status: "waiting", sandboxId: BOX_A, waitingReceiptSeq: 3 }))).toBe(
      true,
    );
    expect(hasRuling(task({ status: "waiting", sandboxId: BOX_A }))).toBe(false);
    expect(hasRuling(task({ status: "running", sandboxId: BOX_A, waitingReceiptSeq: 3 }))).toBe(
      false,
    );
    expect(hasRuling(task({ status: "done", sandboxId: BOX_A, waitingReceiptSeq: 3 }))).toBe(false);
  });

  it("取来的一页里只认序号相等的那一份：不是最新的那份，也不是同沙盒的别的回执", () => {
    const page = pageOf([receipt(5, { report: "第五份" }), receipt(6, { report: "第六份" })]);
    expect(receiptOfSeq(5, page)?.report).toBe("第五份");
    expect(receiptOfSeq(6, page)?.report).toBe("第六份");
    expect(receiptOfSeq(4, page)).toBeUndefined();
    expect(receiptOfSeq(5, undefined)).toBeUndefined();
    expect(receiptOfSeq(5, pageOf([]))).toBeUndefined();
  });

  it("取到哪一步：还没回是 pending；失败原样翻给人看；页里没有那一份是 missing，不冒充「没有裁决」；有就是 ready", () => {
    expect(rulingStateOf(undefined, 5)).toEqual({ kind: "pending" });
    expect(rulingStateOf({ ok: false, failure: NETWORK_FAILURE, details: {} }, 5)).toEqual({
      kind: "failed",
      explanation: { title: "连不上服务器", detail: "检查网络，稍后重试。" },
    });
    expect(rulingStateOf({ ok: true, data: pageOf([receipt(6)]) }, 5)).toEqual({ kind: "missing" });
    expect(rulingStateOf({ ok: true, data: pageOf([receipt(6), receipt(5)]) }, 5)).toEqual({
      kind: "ready",
      receipt: receipt(5),
    });
  });

  it("多久重取：取到了就不再取（一份回执不会变）；还没回、取失败，5 秒一轮再试", () => {
    expect(RECEIPT_RETRY_MS).toBe(5000);
    expect(receiptRefetch({ ok: true, data: pageOf([receipt(5)]) })).toBe(false);
    expect(receiptRefetch(undefined)).toBe(RECEIPT_RETRY_MS);
    expect(receiptRefetch({ ok: false, failure: NETWORK_FAILURE, details: {} })).toBe(
      RECEIPT_RETRY_MS,
    );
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
