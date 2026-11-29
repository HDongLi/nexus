import { eventName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  payloadSchemas,
  TASK_CANCELED,
  TASK_DISPATCHED,
  TASK_DONE,
  TASK_ENQUEUED,
  TASK_FAILED,
  TASK_PINNED,
  TASK_RESUMED,
  TASK_WAITING,
} from "./events.ts";

/**
 * 八个事件（规格 Q-53 的单元验收）：名字都过 eventName，模块名是 queue；payload 都是 strictObject——
 * 多一个键当场抛，Q-54（不带任务说明、回执正文、路径、凭据）靠这道闸保住。
 */

const EIGHT = [
  TASK_ENQUEUED,
  TASK_DISPATCHED,
  TASK_PINNED,
  TASK_WAITING,
  TASK_RESUMED,
  TASK_DONE,
  TASK_FAILED,
  TASK_CANCELED,
] as const;

const U1 = "00000000-0000-4000-8000-000000000001";
const U2 = "00000000-0000-4000-8000-000000000002";
const U3 = "00000000-0000-4000-8000-000000000003";

describe("八个事件的名字（规格 Q-53）", () => {
  it("全是三段，模块名是 queue，登记里恰好这八个", () => {
    for (const name of EIGHT) {
      expect(eventName.safeParse(name).success, name).toBe(true);
      expect(name.startsWith("queue."), name).toBe(true);
    }
    expect(Object.keys(payloadSchemas).sort()).toEqual([...EIGHT].sort());
  });
});

describe("payload 的形状闸（规格 Q-54）", () => {
  const check = (name: string, payload: unknown): boolean | undefined =>
    payloadSchemas[name]?.safeParse(payload).success;

  it("enqueued：actorId 可省（平台自己入队的不带）；dedupeKey 没有是空串；多带正文不过", () => {
    const base = {
      taskId: U1,
      projectId: U2,
      priority: "normal",
      attempt: 1,
      source: "api",
      dedupeKey: "",
    };
    expect(check(TASK_ENQUEUED, { ...base, actorId: U3 })).toBe(true);
    expect(check(TASK_ENQUEUED, base)).toBe(true);
    expect(check(TASK_ENQUEUED, { ...base, text: "不该在" })).toBe(false);
    expect(check(TASK_ENQUEUED, { ...base, priority: "urgent" })).toBe(false);
    // 来源不能是空的；它合不合模块名的规矩在入队那扇门验（enqueue.test.ts）。
    expect(check(TASK_ENQUEUED, { ...base, source: "" })).toBe(false);
  });

  it("dispatched：四个键，不多不少", () => {
    expect(check(TASK_DISPATCHED, { taskId: U1, projectId: U2, sandboxId: U3, attempt: 2 })).toBe(
      true,
    );
    expect(check(TASK_DISPATCHED, { taskId: U1, projectId: U2, sandboxId: U3 })).toBe(false);
    expect(
      check(TASK_DISPATCHED, { taskId: U1, projectId: U2, sandboxId: U3, attempt: 2, actorId: U3 }),
    ).toBe(false);
  });

  it("pinned、canceled：操作者必带；取消没有沙盒时 sandboxId 是空串", () => {
    expect(check(TASK_PINNED, { taskId: U1, projectId: U2, actorId: U3 })).toBe(true);
    expect(check(TASK_PINNED, { taskId: U1, projectId: U2 })).toBe(false);
    expect(check(TASK_CANCELED, { taskId: U1, projectId: U2, sandboxId: "", actorId: U3 })).toBe(
      true,
    );
    expect(
      check(TASK_CANCELED, { taskId: U1, projectId: U2, sandboxId: "not-a-uuid", actorId: U3 }),
    ).toBe(false);
  });

  it("waiting：cause 六者之一；receiptSeq 有回执才带", () => {
    const base = { taskId: U1, projectId: U2, sandboxId: U3, cause: "blocked" };
    for (const cause of ["blocked", "stalled", "exited", "stopped", "restart", "conflict"]) {
      expect(check(TASK_WAITING, { ...base, cause }), cause).toBe(true);
    }
    expect(check(TASK_WAITING, { ...base, cause: "no_output" })).toBe(false);
    expect(check(TASK_WAITING, { ...base, receiptSeq: 7 })).toBe(true);
    expect(check(TASK_WAITING, { ...base, receiptSeq: 0 })).toBe(false);
    expect(check(TASK_WAITING, { ...base, actorId: U3 })).toBe(false);
  });

  it("resumed：cause 是 resume 或 message，回话的人必带", () => {
    expect(check(TASK_RESUMED, { taskId: U1, projectId: U2, cause: "resume", actorId: U3 })).toBe(
      true,
    );
    expect(check(TASK_RESUMED, { taskId: U1, projectId: U2, cause: "message", actorId: U3 })).toBe(
      true,
    );
    expect(check(TASK_RESUMED, { taskId: U1, projectId: U2, cause: "message" })).toBe(false);
  });

  it("done：outcome 三者之一；mergeCommit 没有就是空串；人合的带合入的人，队列自己合的不带", () => {
    const base = {
      taskId: U1,
      projectId: U2,
      sandboxId: U3,
      outcome: "merged",
      mergeCommit: "abc",
    };
    for (const outcome of ["merged", "no_changes", "merged_by_person"]) {
      expect(
        check(TASK_DONE, { ...base, outcome, mergeCommit: outcome === "merged" ? "abc" : "" }),
        outcome,
      ).toBe(true);
    }
    expect(check(TASK_DONE, { ...base, outcome: "merged_by_person", actorId: U3 })).toBe(true);
    expect(check(TASK_DONE, { ...base, mergeCommit: null })).toBe(false);
    expect(check(TASK_DONE, { ...base, outcome: "preview" })).toBe(false);
  });

  it("failed：cause 是 reported 或 dispatch；没建出沙盒就失败的 sandboxId 是空串", () => {
    const base = { taskId: U1, projectId: U2, sandboxId: "" };
    expect(check(TASK_FAILED, { ...base, cause: "dispatch" })).toBe(true);
    expect(check(TASK_FAILED, { ...base, sandboxId: U3, cause: "reported", receiptSeq: 3 })).toBe(
      true,
    );
    expect(check(TASK_FAILED, { ...base, cause: "no_output" })).toBe(false);
  });

  it("每个事件多带一段任务说明都过不去（Q-54 的闸对八个都在）", () => {
    const samples: Record<string, Record<string, unknown>> = {
      [TASK_ENQUEUED]: {
        taskId: U1,
        projectId: U2,
        priority: "low",
        attempt: 1,
        source: "api",
        dedupeKey: "",
      },
      [TASK_DISPATCHED]: { taskId: U1, projectId: U2, sandboxId: U3, attempt: 1 },
      [TASK_PINNED]: { taskId: U1, projectId: U2, actorId: U3 },
      [TASK_WAITING]: { taskId: U1, projectId: U2, sandboxId: U3, cause: "stalled" },
      [TASK_RESUMED]: { taskId: U1, projectId: U2, cause: "resume", actorId: U3 },
      [TASK_DONE]: { taskId: U1, projectId: U2, sandboxId: U3, outcome: "merged", mergeCommit: "" },
      [TASK_FAILED]: { taskId: U1, projectId: U2, sandboxId: U3, cause: "reported" },
      [TASK_CANCELED]: { taskId: U1, projectId: U2, sandboxId: "", actorId: U3 },
    };
    expect(Object.keys(samples)).toHaveLength(8);
    for (const [name, payload] of Object.entries(samples)) {
      expect(check(name, payload), name).toBe(true);
      expect(check(name, { ...payload, text: "不该在" }), name).toBe(false);
      expect(check(name, { ...payload, report: "不该在" }), name).toBe(false);
    }
  });
});
