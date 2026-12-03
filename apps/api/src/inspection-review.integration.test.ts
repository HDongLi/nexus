import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitUntil } from "./testing/claude.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  I,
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
 * 事后问的两处边界（2026-12-03 审查 review-12 的 D-03 之 M14、D-04 补的用例；规格 IN-25、IN-14）：
 * 置信度恰等于阈值也算疑似；排着的那一条取出来时再看一眼闸和模型层开关，关着的丢掉、不问不记，在途的那一条照旧跑完。
 * 单独成文件只因为 inspection-model 贴着行数上限。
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

describe("判了疑似的边界（IN-25）", () => {
  it("置信度恰等于阈值也算疑似：事件一条（带那个置信度和那条消息的请求号）、最近记录一条、轨迹多一条系统条目", async () => {
    // 阈值 0.85，假模型层恰好回 0.85：规格写的是「不低于阈值」
    const stage = await stageInspection(db(), await roots.fresh(), {
      fake: { behavior: "flag", confidence: 0.85 },
    });
    try {
      expect((await enableModel(stage, { threshold: 0.85 })).status).toBe(200);
      await idle(stage);
      const chat = await chatOf(stage, "edge-member");
      const flaggedBefore = (await eventsOf(db(), "inspection", "inspection.model.flagged")).length;
      expect((await sendMessage(stage, chat, SUSPICIOUS_TEXT, "msg-edge")).status).toBe(201);
      await idle(stage);
      expect(stage.fake.askCalls()).toBe(1);
      const flagged = await eventsOf(db(), "inspection", "inspection.model.flagged");
      expect(flagged).toHaveLength(flaggedBefore + 1);
      expect(flagged.at(-1)?.payload).toMatchObject({
        sessionId: chat.sessionId,
        projectId: chat.projectId,
        confidence: 0.85,
      });
      expect(flagged.at(-1)?.trace_id).toBe("msg-edge");
      expect(await eventsOf(db(), "inspection", "inspection.model.unanswered")).toHaveLength(0);
      const recent = (
        (await callJson(stage.app, I.status, await adminCookie(stage))).body as {
          status: { recent: Array<{ kind: string; detail: Record<string, unknown> }> };
        }
      ).status.recent;
      expect(recent[0]).toMatchObject({
        kind: "flagged",
        detail: { sessionId: chat.sessionId, confidence: 0.85 },
      });
      const transcript = await transcriptOf(stage, chat);
      expect(transcript.at(-1)?.kind).toBe("system");
      expect(transcript.at(-1)?.text).toBe(
        "安检提示：第 1 条消息疑似含真实凭据（置信 85%），已按原文发给代理。如果不是有意传输，请更换那枚凭据。",
      );
    } finally {
      await stage.stop();
    }
  });
});

describe("排队期间关了闸或模型层（IN-14「模型层也不跑」）", () => {
  it.each([
    ["闸", { enabled: false }],
    ["模型层", { model: { enabled: false } }],
  ] as const)(
    "关的是%s：排着的那一条取出来时不问不记，在途的那一条照旧跑完",
    async (_name, patch) => {
      // 模型层挂起、在途上限 1：第一条在途、第二条排着；此刻关；放行假模型层（回 0.9）。
      const stage = await stageInspection(db(), await roots.fresh(), {
        fake: { behavior: "hang" },
        inspection: { tuning: { maxInFlight: 1, maxQueued: 4 } },
      });
      try {
        expect((await enableModel(stage)).status).toBe(200);
        await idle(stage);
        const chat = await chatOf(stage, "queued-member");
        expect((await sendMessage(stage, chat, SUSPICIOUS_TEXT, "msg-queued-1")).status).toBe(201);
        // 等第一个问答请求真的到了假模型层（挂起中）——请求在路上要过几毫秒
        await waitUntil(
          "第一个问答请求到达假模型层",
          async () => stage.fake.askCalls() >= 1,
          async () => dumpWarnings(stage.app),
        );
        expect((await sendMessage(stage, chat, "第二条 密码", "msg-queued-2")).status).toBe(201);
        expect(stage.app.inspection.service.state()).toMatchObject({ inFlight: 1, queued: 1 });
        expect(stage.fake.askCalls()).toBe(1);

        // 此刻关
        expect(
          (
            await callJson(stage.app, I.config, await adminCookie(stage), {
              method: "PATCH",
              body: patch,
            })
          ).status,
        ).toBe(200);
        // 放行假模型层：在途的那一条按 0.9 回（疑似一条）；排着的那一条不再问
        stage.fake.set("flag");
        stage.fake.release();
        await idle(stage);
        expect(stage.fake.askCalls(), dumpWarnings(stage.app)).toBe(1);
        const flagged = await eventsOf(db(), "inspection", "inspection.model.flagged");
        expect(flagged.map((row) => row.trace_id)).toEqual(["msg-queued-1"]);
        expect(await eventsOf(db(), "inspection", "inspection.model.unanswered")).toHaveLength(0);
        expect(stage.app.inspection.service.state()).toMatchObject({ inFlight: 0, queued: 0 });
        expect((await entries(db(), chat.sessionId)).map((row) => row.kind)).toEqual([
          "user",
          "user",
          "system",
        ]);
      } finally {
        await stage.stop();
      }
    },
  );
});
