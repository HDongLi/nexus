import { describe, expect, it } from "vitest";
import { eventName } from "@nexus/contracts";
import { payloadSchemas } from "./events.ts";

/**
 * 事件表（规格 A-67 的表）的形状闸：十一个名字都过 eventName（A-67 的单元验收），
 * payload 都是 strictObject——多一个键当场抛，A-68（事件不带正文、不带路径、不带凭据）靠这道闸保住。
 */

const ELEVEN_EVENTS = [
  "sessions.session.created",
  "sessions.session.started",
  "sessions.session.stopped",
  // 第十一个（2026-12-01 T-0065，规格 A-75）：收起会话。
  "sessions.session.archived",
  "sessions.message.sent",
  "sessions.message.redacted",
  "sessions.sandbox.created",
  "sessions.sandbox.merged",
  "sessions.sandbox.conflicted",
  "sessions.sandbox.discarded",
  "sessions.receipt.recorded",
];

describe("十一个事件的名字都过 eventName（A-67）", () => {
  it("全是三段，模块名是 sessions", () => {
    for (const name of ELEVEN_EVENTS) {
      expect(eventName.safeParse(name).success, name).toBe(true);
    }
    expect(Object.keys(payloadSchemas).sort()).toEqual([...ELEVEN_EVENTS].sort());
  });
});

describe("payload 的形状闸（A-68 的那道闸）", () => {
  it("多一个键不过", () => {
    const check = payloadSchemas["sessions.message.sent"];
    expect(
      check?.safeParse({
        sessionId: "00000000-0000-4000-8000-000000000001",
        seq: 1,
        actorId: "00000000-0000-4000-8000-000000000002",
        attachmentCount: 0,
        redacted: false,
      }).success,
    ).toBe(true);
    // 多带一段正文：当场过不去（A-68）。
    expect(
      check?.safeParse({
        sessionId: "00000000-0000-4000-8000-000000000001",
        seq: 1,
        actorId: "00000000-0000-4000-8000-000000000002",
        attachmentCount: 0,
        redacted: false,
        text: "不该在",
      }).success,
    ).toBe(false);
  });

  it("redacted 的 hits 只有类型和次数，没有命中的原文", () => {
    const check = payloadSchemas["sessions.message.redacted"];
    expect(
      check?.safeParse({
        sessionId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        direction: "in",
        hits: [{ type: "github-token", count: 2, matched: "ghp_xxx" }],
      }).success,
    ).toBe(false);
    expect(
      check?.safeParse({
        sessionId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        direction: "out",
        hits: [{ type: "github-token", count: 1 }],
      }).success,
    ).toBe(true);
  });

  it("stopped 的 actorId 可选；started 的 cause 三个值", () => {
    const stopped = payloadSchemas["sessions.session.stopped"];
    const base = {
      sessionId: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000002",
      reason: "exited",
      exitCode: 7,
    };
    expect(stopped?.safeParse(base).success).toBe(true);
    expect(
      stopped?.safeParse({ ...base, actorId: "00000000-0000-4000-8000-000000000003" }).success,
    ).toBe(true);
    expect(stopped?.safeParse({ ...base, reason: "person" }).success).toBe(true);
    const started = payloadSchemas["sessions.session.started"];
    for (const cause of ["person", "message", "sandbox_conflict"]) {
      expect(
        started?.safeParse({
          sessionId: "00000000-0000-4000-8000-000000000001",
          projectId: "00000000-0000-4000-8000-000000000002",
          kind: "chat",
          actorId: "00000000-0000-4000-8000-000000000003",
          cause,
        }).success,
        cause,
      ).toBe(true);
    }
  });

  it("receipt.recorded 的沙盒编号可为空", () => {
    const check = payloadSchemas["sessions.receipt.recorded"];
    expect(
      check?.safeParse({
        receiptSeq: 1,
        sessionId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        sandboxId: null,
        audience: "user",
        status: "done",
        asksCount: 0,
        emitsCount: 0,
      }).success,
    ).toBe(true);
  });
});

/**
 * 七个事件的 actorId 可省（2026-11-29 第 5 片加盖，设计 05「会话模块要加的几样」第 4 条）：
 * 队列以平台自己的身份调本模块的用例，平台自己做的事没有操作者，事件里就不带这个键。
 * 人触发的路径永远带——带键的形状照旧过，发出去的事件一个字节不变。
 */
const U1 = "00000000-0000-4000-8000-000000000001";
const U2 = "00000000-0000-4000-8000-000000000002";
const U3 = "00000000-0000-4000-8000-000000000003";

/** 七个事件各自的 payload，去掉 actorId 之后的那个形状。 */
const WITHOUT_ACTOR: Record<string, Record<string, unknown>> = {
  "sessions.session.created": { sessionId: U1, projectId: U2, kind: "sandbox", name: "t" },
  "sessions.session.started": { sessionId: U1, projectId: U2, kind: "sandbox", cause: "queue" },
  "sessions.message.sent": { sessionId: U1, seq: 1, attachmentCount: 0, redacted: false },
  "sessions.sandbox.created": {
    sandboxId: U1,
    projectId: U2,
    task: "t",
    branch: "nexus-task/t",
    baseCommit: "b",
  },
  "sessions.sandbox.merged": {
    sandboxId: U1,
    projectId: U2,
    task: "t",
    mergeCommit: "m",
    commits: 1,
  },
  "sessions.sandbox.conflicted": {
    sandboxId: U1,
    projectId: U2,
    task: "t",
    commits: 1,
    resolveDispatched: true,
  },
  "sessions.sandbox.discarded": {
    sandboxId: U1,
    projectId: U2,
    task: "t",
    unmergedCommits: 0,
    forced: false,
  },
};

describe("七个事件的 actorId 可省（第 5 片加盖）", () => {
  it("表驱动：带键照旧过、缺键也过；空串、null、不是 uuid 不过；多一个键照旧不过", () => {
    expect(Object.keys(WITHOUT_ACTOR)).toHaveLength(7);
    for (const [name, base] of Object.entries(WITHOUT_ACTOR)) {
      const check = payloadSchemas[name];
      expect(check, name).toBeDefined();
      expect(check?.safeParse({ ...base, actorId: U3 }).success, `${name} 带 actorId`).toBe(true);
      expect(check?.safeParse(base).success, `${name} 缺 actorId`).toBe(true);
      // 没有操作者是缺键，不是空串（原先 insertSessionInTx 写的 `?? ""` 过不了 uuid），也不是 null。
      expect(check?.safeParse({ ...base, actorId: "" }).success, `${name} 空串`).toBe(false);
      expect(check?.safeParse({ ...base, actorId: null }).success, `${name} null`).toBe(false);
      expect(check?.safeParse({ ...base, actorId: "nope" }).success, `${name} 不是 uuid`).toBe(
        false,
      );
      // strictObject 的闸没松：多一个键（比如正文）照样当场抛。
      expect(check?.safeParse({ ...base, text: "不该在" }).success, `${name} 多一个键`).toBe(false);
    }
  });

  it("started 的 cause 四个值：person、message、sandbox_conflict、queue；别的不过", () => {
    const started = payloadSchemas["sessions.session.started"];
    const base = { sessionId: U1, projectId: U2, kind: "chat", actorId: U3 };
    for (const cause of ["person", "message", "sandbox_conflict", "queue"]) {
      expect(started?.safeParse({ ...base, cause }).success, cause).toBe(true);
      // 平台自己带起的：缺 actorId、cause 是 queue。
      expect(
        started?.safeParse({ sessionId: U1, projectId: U2, kind: "sandbox", cause }).success,
        `${cause} 缺键`,
      ).toBe(true);
    }
    for (const cause of ["dispatch", "", "Queue"]) {
      expect(started?.safeParse({ ...base, cause }).success, cause).toBe(false);
    }
  });

  it("另外三个的形状没动：stopped、message.redacted 的 actorId 本来就可省；receipt.recorded 没有这个键", () => {
    const stoppedBase = { sessionId: U1, projectId: U2, reason: "platform", exitCode: null };
    const stopped = payloadSchemas["sessions.session.stopped"];
    expect(stopped?.safeParse(stoppedBase).success).toBe(true);
    expect(stopped?.safeParse({ ...stoppedBase, actorId: U3 }).success).toBe(true);
    const redacted = payloadSchemas["sessions.message.redacted"];
    const redactedBase = { sessionId: U1, projectId: U2, direction: "in", hits: [] };
    expect(redacted?.safeParse(redactedBase).success).toBe(true);
    expect(redacted?.safeParse({ ...redactedBase, actorId: U3 }).success).toBe(true);
    const receipt = payloadSchemas["sessions.receipt.recorded"];
    const receiptBase = {
      receiptSeq: 1,
      sessionId: U1,
      projectId: U2,
      sandboxId: null,
      audience: "user",
      status: "done",
      asksCount: 0,
      emitsCount: 0,
    };
    expect(receipt?.safeParse(receiptBase).success).toBe(true);
    expect(receipt?.safeParse({ ...receiptBase, actorId: U3 }).success).toBe(false);
  });
});

/**
 * 收起事件（2026-12-01 T-0065，规格 A-67 的表）：键集合同 created——sessionId、projectId、kind、name、actorId。
 * actorId 可省：人收的是人，废弃沙盒时连带收的是点废弃的人；队列以平台自己的身份废弃时没有操作者，就不带这个键。
 */
describe("sessions.session.archived 的形状（规格 A-75、A-77）", () => {
  const base = { sessionId: U1, projectId: U2, kind: "chat", name: "问设计" };

  it("带 actorId、缺 actorId 都过；空串、null、不是 uuid 不过；多一个键（正文）不过；kind 只有三种", () => {
    const check = payloadSchemas["sessions.session.archived"];
    expect(check?.safeParse({ ...base, actorId: U3 }).success, "带 actorId").toBe(true);
    expect(check?.safeParse(base).success, "缺 actorId（平台废弃沙盒时连带收的）").toBe(true);
    expect(check?.safeParse({ ...base, actorId: "" }).success, "空串").toBe(false);
    expect(check?.safeParse({ ...base, actorId: null }).success, "null").toBe(false);
    expect(check?.safeParse({ ...base, actorId: "nope" }).success, "不是 uuid").toBe(false);
    // 事件不带正文（A-68）：多一个键当场抛。
    expect(check?.safeParse({ ...base, text: "不该在" }).success, "多一个键").toBe(false);
    for (const kind of ["main", "chat", "sandbox"]) {
      expect(check?.safeParse({ ...base, kind }).success, kind).toBe(true);
    }
    expect(check?.safeParse({ ...base, kind: "task" }).success).toBe(false);
    // 少一个键也不过：name 是表里有的。
    expect(check?.safeParse({ sessionId: U1, projectId: U2, kind: "chat" }).success).toBe(false);
  });
});
