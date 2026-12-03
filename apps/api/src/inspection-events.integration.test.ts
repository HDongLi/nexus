import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  I,
  KNOWN_CREDENTIAL,
  SUSPICIOUS_TEXT,
  adminCookie,
  callJson,
  chatOf,
  enableModel,
  eventsOf,
  sendMessage,
  stageInspection,
  type InspectionStage,
} from "./testing/inspection-stage.ts";

/**
 * 四个事件逐场景（规格 IN-28、IN-29）：类型、source、没有 subject、键集合与表一致，人触发的两条 traceId 等于响应头，
 * 模型层的两条带那条消息的请求号；每个事件序列化后不含发出去的消息、样例、已知串、DATA_DIR 的值。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: InspectionStage;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  stage = await stageInspection(database.db, await roots.fresh());
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await roots.removeAll();
  await database.close();
});

const db = () => database.db;
const SELFTEST_SAMPLE = "sk-ant-api03-abcdefGHIJKLMN1234567890";

describe("人触发的两条（配置、自检）", () => {
  it("config.updated：type、source 是 inspection、没有 subject、键恰好 actorId 和 changes；traceId 等于响应头", async () => {
    const admin = await adminCookie(stage);
    const before = (await eventsOf(db(), "inspection", "inspection.config.updated")).length;
    const reply = await callJson(stage.app, I.config, admin, {
      method: "PATCH",
      body: { enabled: false },
      requestId: "evt-config-0001",
    });
    expect(reply.status).toBe(200);
    const rows = await eventsOf(db(), "inspection", "inspection.config.updated");
    expect(rows).toHaveLength(before + 1);
    const event = rows.at(-1);
    expect(event?.type).toBe("inspection.config.updated");
    expect(event?.source).toBe("inspection");
    expect(event?.subject).toBeNull();
    expect(Object.keys(event?.payload ?? {}).sort()).toEqual(["actorId", "changes"]);
    expect(event?.payload.changes).toEqual({ enabled: { from: true, to: false } });
    expect(event?.trace_id).toBe(reply.requestId);
    expect(reply.requestId).toBe("evt-config-0001");
    // 开回闸：下面模型层的两条要闸开着才会问
    expect(
      (await callJson(stage.app, I.config, admin, { method: "PATCH", body: { enabled: true } }))
        .status,
    ).toBe(200);
  });

  it("selftest.run：键恰好 passed、hits、actorId；不带样例的正文；traceId 等于响应头", async () => {
    const admin = await adminCookie(stage);
    const before = (await eventsOf(db(), "inspection", "inspection.selftest.run")).length;
    const reply = await callJson(stage.app, I.selftest, admin, {
      method: "POST",
      requestId: "evt-selftest-0001",
    });
    expect(reply.status).toBe(200);
    const rows = await eventsOf(db(), "inspection", "inspection.selftest.run");
    expect(rows).toHaveLength(before + 1);
    const event = rows.at(-1);
    expect(event?.source).toBe("inspection");
    expect(event?.subject).toBeNull();
    expect(event?.payload).toEqual({
      passed: true,
      hits: [{ type: "anthropic-key", count: 1 }],
      actorId: expect.any(String),
    });
    expect(event?.trace_id).toBe(reply.requestId);
    expect(JSON.stringify(event)).not.toContain(SELFTEST_SAMPLE);
  });
});

describe("模型层的两条（疑似、没答上）", () => {
  it("flagged：键恰好 sessionId、projectId、confidence、traceId；没有 actorId；信封和载荷里的请求号都是那条消息的", async () => {
    stage.fake.set("flag");
    expect((await enableModel(stage)).status).toBe(200);
    const chat = await chatOf(stage, "evt-flagged");
    const before = (await eventsOf(db(), "inspection", "inspection.model.flagged")).length;
    const sent = await sendMessage(stage, chat, SUSPICIOUS_TEXT, "msg-flagged-0001");
    expect(sent.status, dumpWarnings(stage.app)).toBe(201);
    await stage.app.inspection.service.whenIdle();
    const rows = await eventsOf(db(), "inspection", "inspection.model.flagged");
    expect(rows, dumpWarnings(stage.app)).toHaveLength(before + 1);
    const event = rows.at(-1);
    expect(event?.source).toBe("inspection");
    expect(event?.subject).toBeNull();
    expect(Object.keys(event?.payload ?? {}).sort()).toEqual([
      "confidence",
      "projectId",
      "sessionId",
      "traceId",
    ]);
    expect(event?.payload).toMatchObject({
      sessionId: chat.sessionId,
      projectId: chat.projectId,
      confidence: 0.9,
      traceId: "msg-flagged-0001",
    });
    expect(event?.trace_id).toBe("msg-flagged-0001");
  });

  it("unanswered：键恰好 reason、projectId；信封上带那条消息的请求号，载荷里没有", async () => {
    stage.fake.set("refuse");
    const chat = await chatOf(stage, "evt-unanswered");
    const before = (await eventsOf(db(), "inspection", "inspection.model.unanswered")).length;
    const sent = await sendMessage(
      stage,
      chat,
      "再帮我看看 password 那一行",
      "msg-unanswered-0001",
    );
    expect(sent.status).toBe(201);
    await stage.app.inspection.service.whenIdle();
    const rows = await eventsOf(db(), "inspection", "inspection.model.unanswered");
    expect(rows).toHaveLength(before + 1);
    const event = rows.at(-1);
    expect(event?.source).toBe("inspection");
    expect(event?.subject).toBeNull();
    expect(event?.payload).toEqual({ reason: "unreachable", projectId: chat.projectId });
    expect(event?.trace_id).toBe("msg-unanswered-0001");
  });

  it("四个事件序列化后不含发出去的消息、样例、已知串、DATA_DIR 的值", async () => {
    const all = await eventsOf(db(), "inspection");
    const text = JSON.stringify(all);
    expect(all.map((row) => row.type).sort()).toEqual([
      "inspection.config.updated",
      "inspection.config.updated",
      "inspection.config.updated",
      "inspection.model.flagged",
      "inspection.model.unanswered",
      "inspection.selftest.run",
    ]);
    expect(text).not.toContain(SUSPICIOUS_TEXT);
    expect(text).not.toContain("password 那一行");
    expect(text).not.toContain(SELFTEST_SAMPLE);
    expect(text).not.toContain(KNOWN_CREDENTIAL);
    expect(text).not.toContain(stage.root);
    expect(text).not.toContain(stage.root.split("\\").join("/"));
  });
});
