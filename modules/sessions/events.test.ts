import { describe, expect, it } from "vitest";
import { eventName } from "@nexus/contracts";
import { payloadSchemas } from "./events.ts";

/**
 * 事件表（规格 A-67 的表）的形状闸：十四个名字都过 eventName（A-67 的单元验收），
 * payload 都是 strictObject——多一个键当场抛，A-68（事件不带正文、不带路径、不带凭据）靠这道闸保住。
 * 十二到十四个是助手管理的三个（2026-12-02 T-0067，设计 04b「事件」）。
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

/** 助手管理的三个（2026-12-02 T-0067，设计 04b「事件」）：subject 是助手的短名，不是 UUID。 */
const ASSISTANT_EVENTS = [
  "sessions.assistant.created",
  "sessions.assistant.updated",
  "sessions.assistant.deleted",
];

const ALL_EVENTS = [...ELEVEN_EVENTS, ...ASSISTANT_EVENTS];

describe("十四个事件的名字都过 eventName（A-67）", () => {
  it("全是三段，模块名是 sessions", () => {
    for (const name of ALL_EVENTS) {
      expect(eventName.safeParse(name).success, name).toBe(true);
    }
    expect(Object.keys(payloadSchemas).sort()).toEqual([...ALL_EVENTS].sort());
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

/**
 * 助手管理的三个事件（2026-12-02 T-0067，设计 04b「事件」）：subject 是助手的短名，payload 里的 assistantId 也是；
 * actorId 是管理员、必有（管理路由是 admin 级）；changes 只列真变了的键、至少一处，命令和环境变量只记「变了」不记值（A-68）。
 */
describe("助手管理的三个事件的形状（设计 04b「事件」）", () => {
  const base = { assistantId: "fake", actorId: U3 };

  it("created、deleted：四个键，actorId 必有；多一个键（命令、环境变量）不过；assistantId 是短名不是 UUID", () => {
    for (const name of ["sessions.assistant.created", "sessions.assistant.deleted"]) {
      const check = payloadSchemas[name];
      // created 比 deleted 多一个键：种类。
      const good = name.endsWith("created")
        ? { ...base, name: "假助手", adapter: "ndjson" }
        : { ...base, name: "假助手" };
      expect(check?.safeParse(good).success, `${name} 合格`).toBe(true);
      // created 的键恰好四个。
      if (name.endsWith("created"))
        expect(Object.keys(check?.parse(good) ?? {}).sort()).toEqual([
          "actorId",
          "adapter",
          "assistantId",
          "name",
        ]);
      // 管理路由是 admin 级，操作者一定有：缺 actorId 不过（同服务器的三个事件）。
      expect(
        check?.safeParse({ assistantId: "fake", name: "假助手" }).success,
        `${name} 缺 actorId`,
      ).toBe(false);
      expect(
        check?.safeParse({ ...base, name: "假助手", actorId: "" }).success,
        `${name} 空串`,
      ).toBe(false);
      // A-68：命令和环境变量的值不许进事件。
      expect(
        check?.safeParse({ ...base, name: "假助手", command: ["node", "x.ts"] }).success,
        `${name} 多一个键`,
      ).toBe(false);
      expect(
        check?.safeParse({ ...base, name: "假助手", env: { K: "V" } }).success,
        `${name} 多 env`,
      ).toBe(false);
      // 少一个键也不过。
      expect(check?.safeParse(base).success, `${name} 少 name`).toBe(false);
    }
  });

  it("updated：三个键；changes 至少一处；name 与 isDefault 记前后值，其余七样只记 changed: true", () => {
    const check = payloadSchemas["sessions.assistant.updated"];
    expect(check?.safeParse({ ...base, changes: { name: { from: "甲", to: "乙" } } }).success).toBe(
      true,
    );
    expect(
      check?.safeParse({ ...base, changes: { isDefault: { from: false, to: true } } }).success,
    ).toBe(true);
    for (const key of [
      "command",
      "env",
      "envNames",
      "model",
      "effort",
      "resume",
      "adapter",
      "skills",
      "mcpServers",
    ]) {
      expect(
        check?.safeParse({ ...base, changes: { [key]: { changed: true } } }).success,
        key,
      ).toBe(true);
      // 带值的写法不过：命令里可能带路径，环境变量里可能带值（A-68）。
      expect(
        check?.safeParse({ ...base, changes: { [key]: { from: "a", to: "b" } } }).success,
        `${key} 带值`,
      ).toBe(false);
      expect(
        check?.safeParse({ ...base, changes: { [key]: { changed: false } } }).success,
        key,
      ).toBe(false);
    }
    // 一处都没有不过：没变的写不发，发了就必须有内容。
    expect(check?.safeParse({ ...base, changes: {} }).success).toBe(false);
    // 多一个键不过。
    expect(
      check?.safeParse({ ...base, changes: { name: { from: "甲", to: "乙" } }, extra: 1 }).success,
    ).toBe(false);
    expect(
      check?.safeParse({ assistantId: "fake", changes: { name: { from: "甲", to: "乙" } } })
        .success,
    ).toBe(false);
    // openhands 作为 created 的 adapter、sandbox.created 的可选 sourceSessionId（2026-12-10 T-0113）
    expect(
      payloadSchemas["sessions.assistant.created"]?.safeParse({
        ...base,
        name: "OpenHands",
        adapter: "openhands",
      }).success,
    ).toBe(true);
    expect(
      payloadSchemas["sessions.sandbox.created"]?.safeParse({
        ...WITHOUT_ACTOR["sessions.sandbox.created"],
        sourceSessionId: U3,
      }).success,
    ).toBe(true);
  });
});
