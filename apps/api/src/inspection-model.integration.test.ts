import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  I,
  SECRET_TEXT,
  SUSPICIOUS_TEXT,
  adminCookie,
  callJson,
  chatOf,
  enableModel,
  entries,
  eventsOf,
  sendMessage,
  stageInspection,
  transcriptOf,
  type InspectionStage,
} from "./testing/inspection-stage.ts";

/**
 * 模型层的后台工作（规格 IN-22 到 IN-26，IN-27 的「挂起：timeoutMs 内落定」，IN-37 疑似那一半；
 * 设计 12「验证」的 inspection-model）：假模型层挂起时发消息、入队照常 201；问不问的五样；置信度过线记事件、最近记录、
 * 追加一条系统条目（不含正文）；没答上的三种原因与 60 秒一条的限流；关停时在途的调用收干净。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

const db = () => database.db;
const idle = (stage: InspectionStage): Promise<void> => stage.app.inspection.service.whenIdle();
const unansweredCount = (stage: InspectionStage): Promise<number> =>
  eventsOf(stage.db, "inspection", "inspection.model.unanswered").then((rows) => rows.length);

/** 配齐模型层并等第一轮探活落定（自报的模型名在手上，问一次就不再列模型）。 */
async function ready(
  fake: "flag" | "low" | "garbage" | "refuse" | "hang" = "flag",
): Promise<InspectionStage> {
  const stage = await stageInspection(db(), await roots.fresh(), { fake: { behavior: fake } });
  expect((await enableModel(stage)).status).toBe(200);
  await idle(stage);
  return stage;
}

const lastUnanswered = async (stage: InspectionStage): Promise<unknown> =>
  (
    (await callJson(stage.app, I.status, await adminCookie(stage))).body as {
      status: { model: { lastUnanswered: unknown } };
    }
  ).status.model.lastUnanswered;

describe("不占请求路径（IN-22）", () => {
  it("假模型层挂起不回：发消息照常 201、入队照常 201，回来的时候问一次还在途", async () => {
    const stage = await ready("hang");
    try {
      const chat = await chatOf(stage, "hang-member");
      const started = performance.now();
      const sent = await sendMessage(stage, chat, SUSPICIOUS_TEXT);
      const elapsed = performance.now() - started;
      expect(sent.status, dumpWarnings(stage.app)).toBe(201);
      expect(elapsed).toBeLessThan(2_000);
      expect(stage.app.inspection.service.state()).toMatchObject({ inFlight: 1, queued: 0 });
      expect(stage.fake.askCalls()).toBe(1);
      const task = await callJson(
        stage.app,
        `/api/v1/projects/${chat.projectId}/queue/tasks`,
        chat.cookie,
        {
          method: "POST",
          body: { text: "任务说明里提到密码两个字" },
        },
      );
      expect(task.status, dumpWarnings(stage.app)).toBe(201);
      // 入队那一刻不问模型层（裁决 3）：调用数还是 1
      expect(stage.fake.askCalls()).toBe(1);
    } finally {
      await stage.stop();
    }
  });
});

describe("什么时候问（IN-23）", () => {
  it("规则层命中的消息、不带触发词、超过 6000 个码点、交回执：调用数都是 0；五样都成立：1", async () => {
    const stage = await ready("low");
    try {
      const chat = await chatOf(stage, "ask-member");
      const launched = stage.captured;
      // 规则层命中：不问
      expect((await sendMessage(stage, chat, SECRET_TEXT)).status).toBe(201);
      await idle(stage);
      expect(stage.fake.askCalls()).toBe(0);
      // 不带触发词：不问
      expect((await sendMessage(stage, chat, "把端口改成 9000 再试")).status).toBe(201);
      await idle(stage);
      expect(stage.fake.askCalls()).toBe(0);
      // 超过 6000 个码点：不问
      expect((await sendMessage(stage, chat, `密码${"啊".repeat(6000)}`)).status).toBe(201);
      await idle(stage);
      expect(stage.fake.askCalls()).toBe(0);
      // 交回执（出方向）：只有规则层，不问
      const token = launched.at(-1)?.NEXUS_SESSION_CREDENTIAL;
      expect(typeof token).toBe("string");
      const receipt = await stage.app.app.request("/api/v1/receipts", {
        method: "POST",
        headers: {
          host: "127.0.0.1:4261",
          "content-type": "application/json",
          authorization: `Bearer ${token ?? ""}`,
        },
        body: JSON.stringify({ status: "done", report: "做完了，顺便说一句 password 字段没问题" }),
      });
      expect(receipt.status).toBe(201);
      await idle(stage);
      expect(stage.fake.askCalls()).toBe(0);
      // 五样都成立：1（带触发词、规则层没命中、闸开着、模型层开着、文本不长）
      expect((await sendMessage(stage, chat, SUSPICIOUS_TEXT)).status).toBe(201);
      await idle(stage);
      expect(stage.fake.askCalls(), dumpWarnings(stage.app)).toBe(1);
      const body = JSON.parse(stage.fake.requests.at(-1)?.body ?? "{}") as {
        model: string;
        messages: Array<{ role: string; content: string }>;
      };
      expect(body.model).toBe("fake-model");
      expect(body.messages.at(-1)?.content).toBe(SUSPICIOUS_TEXT);
    } finally {
      await stage.stop();
    }
  });
});

describe("判了疑似之后（IN-25）", () => {
  it("回 0.9、阈值 0.85：事件一条、最近记录一条 flagged、轨迹多一条系统条目（含置信度、不含正文）、会话状态不变、会话模块的事件只多 message.sent", async () => {
    const stage = await ready("flag");
    try {
      const chat = await chatOf(stage, "flag-member");
      // 先发一句不带触发词的把会话拉起来：之后比「状态不变」比的才是疑似那一回，不是拉起那一回。
      expect((await sendMessage(stage, chat, "先起一下会话")).status).toBe(201);
      await idle(stage);
      const flaggedBefore = (await eventsOf(db(), "inspection", "inspection.model.flagged")).length;
      const sessionsBefore = (await eventsOf(db(), "sessions")).length;
      const sessionBefore = (
        await callJson(
          stage.app,
          `/api/v1/projects/${chat.projectId}/sessions/${chat.sessionId}`,
          chat.cookie,
        )
      ).body;
      const entriesBefore = (await entries(db(), chat.sessionId)).length;
      expect((await sendMessage(stage, chat, SUSPICIOUS_TEXT, "msg-flag-1")).status).toBe(201);
      await idle(stage);
      expect(await eventsOf(db(), "inspection", "inspection.model.flagged")).toHaveLength(
        flaggedBefore + 1,
      );
      expect(await unansweredCount(stage)).toBe(0);
      // 那条消息自己一条 user，加一条系统条目
      const transcript = await transcriptOf(stage, chat);
      expect(transcript).toHaveLength(entriesBefore + 2);
      const notice = transcript.at(-1);
      expect(notice?.kind).toBe("system");
      expect(notice?.text).toBe(
        "安检提示：第 2 条消息疑似含真实凭据（置信 90%），已按原文发给代理。如果不是有意传输，请更换那枚凭据。",
      );
      expect(notice?.text).not.toContain("password 那一行");
      // 会话状态不变
      const sessionAfter = (
        await callJson(
          stage.app,
          `/api/v1/projects/${chat.projectId}/sessions/${chat.sessionId}`,
          chat.cookie,
        )
      ).body as { session: Record<string, unknown> };
      expect(sessionAfter.session.status).toBe(
        (sessionBefore as { session: { status: string } }).session.status,
      );
      expect(sessionAfter.session.working).toBe(
        (sessionBefore as { session: { working: boolean } }).session.working,
      );
      // 会话模块的事件只多了那条消息自己的 message.sent
      const sessionsAfter = await eventsOf(db(), "sessions");
      expect(sessionsAfter).toHaveLength(sessionsBefore + 1);
      expect(sessionsAfter.at(-1)?.type).toBe("sessions.message.sent");
      const recent = (
        (await callJson(stage.app, I.status, await adminCookie(stage))).body as {
          status: { recent: Array<{ kind: string; detail: Record<string, unknown> }> };
        }
      ).status.recent;
      expect(recent[0]).toMatchObject({
        kind: "flagged",
        detail: { sessionId: chat.sessionId, confidence: 0.9 },
      });
    } finally {
      await stage.stop();
    }
  });

  it("回 0.5：都不记（事件不发、条目不加）", async () => {
    const stage = await ready("low");
    try {
      const chat = await chatOf(stage, "low-member");
      const eventsBefore = (await eventsOf(db(), "inspection")).length;
      expect((await sendMessage(stage, chat, SUSPICIOUS_TEXT)).status).toBe(201);
      await idle(stage);
      expect(stage.fake.askCalls()).toBe(1);
      expect(await eventsOf(db(), "inspection")).toHaveLength(eventsBefore);
      // 那条消息自己照常落轨迹；系统条目一条不加
      expect((await entries(db(), chat.sessionId)).map((row) => row.kind)).toEqual(["user"]);
      expect(await lastUnanswered(stage)).toBeNull();
    } finally {
      await stage.stop();
    }
  });
});

describe("没答上时（IN-26）", () => {
  it("挂起到超时：消息 201，timeoutMs 到点记 timeout；立刻拒绝 unreachable；回不合法的东西 bad-answer", async () => {
    const hang = await stageInspection(db(), await roots.fresh(), { fake: { behavior: "hang" } });
    try {
      expect((await enableModel(hang, { timeoutMs: 1000 })).status).toBe(200);
      await idle(hang);
      const chat = await chatOf(hang, "timeout-member");
      expect((await sendMessage(hang, chat, SUSPICIOUS_TEXT, "msg-timeout")).status).toBe(201);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await unansweredCount(hang)).toBe(0);
      // 在途的那一问还挂着：这里只拨表、不等它（等它就等到超时那只定时器落定为止，见下面）
      hang.clock.tick(999);
      expect(await unansweredCount(hang)).toBe(0);
      await hang.advance(1);
      expect(await eventsOf(db(), "inspection", "inspection.model.unanswered")).toEqual([
        expect.objectContaining({
          type: "inspection.model.unanswered",
          trace_id: "msg-timeout",
          payload: { reason: "timeout", projectId: chat.projectId },
        }),
      ]);
      expect(await lastUnanswered(hang)).toEqual({
        at: "2026-12-03T08:00:01.000Z",
        reason: "timeout",
      });
      expect(hang.timers.pendingCount()).toBe(1);
    } finally {
      await hang.stop();
    }
    for (const [behavior, reason] of [
      ["refuse", "unreachable"],
      ["garbage", "bad-answer"],
    ] as const) {
      const stage = await ready(behavior);
      try {
        const chat = await chatOf(stage, `${behavior}-member`);
        expect((await sendMessage(stage, chat, SUSPICIOUS_TEXT)).status).toBe(201);
        await idle(stage);
        const rows = await eventsOf(db(), "inspection", "inspection.model.unanswered");
        expect(
          rows.map((row) => row.payload.reason),
          dumpWarnings(stage.app),
        ).toEqual([reason]);
        expect(await lastUnanswered(stage)).toEqual({ at: "2026-12-03T08:00:00.000Z", reason });
        // 没答上不改消息的处置：轨迹里只有那条消息本身
        expect((await entries(db(), chat.sessionId)).map((row) => row.kind)).toEqual(["user"]);
      } finally {
        await stage.stop();
      }
    }
  });

  it("60 秒内连着三次不通：事件一条，lastUnanswered 是第三次的时刻；不同原因各算各的；模型层关着什么也不记", async () => {
    const stage = await ready("refuse");
    try {
      const chat = await chatOf(stage, "burst-member");
      for (let i = 0; i < 3; i += 1) {
        expect((await sendMessage(stage, chat, `第 ${String(i)} 次问密码`)).status).toBe(201);
        await idle(stage);
        await stage.advance(10_000);
      }
      expect(await eventsOf(db(), "inspection", "inspection.model.unanswered")).toHaveLength(1);
      expect(await lastUnanswered(stage)).toEqual({
        at: "2026-12-03T08:00:20.000Z",
        reason: "unreachable",
      });
      // 够 60 秒才发下一条
      await stage.advance(30_000);
      expect((await sendMessage(stage, chat, "再问一次密码")).status).toBe(201);
      await idle(stage);
      expect(await eventsOf(db(), "inspection", "inspection.model.unanswered")).toHaveLength(2);
      // 模型层关着：什么也不记
      const asks = stage.fake.askCalls();
      // 关模型层这一下自己有一条 config.updated：基线取在它之后
      expect(
        (
          await callJson(stage.app, I.config, await adminCookie(stage), {
            method: "PATCH",
            body: { model: { enabled: false } },
          })
        ).status,
      ).toBe(200);
      const before = (await eventsOf(db(), "inspection")).length;
      expect((await sendMessage(stage, chat, "关着的时候问密码")).status).toBe(201);
      await stage.advance(120_000);
      expect(stage.fake.askCalls()).toBe(asks);
      expect(await eventsOf(db(), "inspection")).toHaveLength(before);
      expect(stage.app.inspection.service.state()).toMatchObject({ inFlight: 0, queued: 0 });
    } finally {
      await stage.stop();
    }
  });

  it("不同原因各算各的：60 秒内先超时后连不上，两条事件", async () => {
    const stage = await stageInspection(db(), await roots.fresh(), { fake: { behavior: "hang" } });
    try {
      expect((await enableModel(stage, { timeoutMs: 500 })).status).toBe(200);
      await idle(stage);
      const chat = await chatOf(stage, "mixed-member");
      expect((await sendMessage(stage, chat, SUSPICIOUS_TEXT)).status).toBe(201);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await stage.advance(500);
      stage.fake.set("refuse");
      expect((await sendMessage(stage, chat, SUSPICIOUS_TEXT)).status).toBe(201);
      await idle(stage);
      const rows = await eventsOf(db(), "inspection", "inspection.model.unanswered");
      expect(rows.map((row) => row.payload.reason)).toEqual(["timeout", "unreachable"]);
      expect(await lastUnanswered(stage)).toEqual({
        at: "2026-12-03T08:00:00.500Z",
        reason: "unreachable",
      });
    } finally {
      await stage.stop();
    }
  });
});

describe("平台关停（IN-27、IN-35）", () => {
  it("在途的问一次收干净：排着的丢掉、在途的中止什么都不记，定时器队列空", async () => {
    const stage = await stageInspection(db(), await roots.fresh(), {
      fake: { behavior: "hang" },
      inspection: { tuning: { maxInFlight: 1, maxQueued: 2 } },
    });
    try {
      await enableModel(stage);
      await idle(stage);
      const chat = await chatOf(stage, "stop-member");
      for (const text of [SUSPICIOUS_TEXT, "第二条 密码", "第三条 密码"]) {
        expect((await sendMessage(stage, chat, text)).status).toBe(201);
      }
      expect(stage.app.inspection.service.state()).toMatchObject({ inFlight: 1, queued: 2 });
      const before = (await eventsOf(db(), "inspection")).length;
      await stage.app.inspection.service.shutdown();
      expect(stage.app.inspection.service.state()).toMatchObject({
        stopping: true,
        inFlight: 0,
        queued: 0,
        pendingTimers: 0,
      });
      expect(stage.timers.pendingCount()).toBe(0);
      await stage.advance(120_000);
      stage.fake.release();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await eventsOf(db(), "inspection")).toHaveLength(before);
      expect((await entries(db(), chat.sessionId)).map((row) => row.kind)).toEqual([
        "user",
        "user",
        "user",
      ]);
      // 关停之后 review 一来就回
      stage.app.inspection.service.review({
        sessionId: chat.sessionId,
        projectId: chat.projectId,
        seq: 9,
        text: SUSPICIOUS_TEXT,
        hits: [],
        traceId: undefined,
      });
      expect(stage.app.inspection.service.state()).toMatchObject({ inFlight: 0, queued: 0 });
    } finally {
      await stage.stop();
    }
  });
});
