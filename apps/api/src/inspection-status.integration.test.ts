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
  sendMessage,
  stageInspection,
  type InspectionStage,
} from "./testing/inspection-stage.ts";

/**
 * 状态（规格 IN-15、IN-17；设计 12「验证」的 inspection-status）：四种记录各造一条——四条、新的在前、四种各一、
 * 序列化后不含任何一段正文；造 35 条命中只回 30，最早的不在；读状态不触发探活（调用数不变）。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: InspectionStage;

interface RecentRecord {
  at: string;
  kind: string;
  detail: Record<string, unknown>;
}

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  // 探活的节拍拨大：读状态那一条要验「读不探」，别让约着的下一轮撞上来
  stage = await stageInspection(database.db, await roots.fresh(), {
    inspection: { tuning: { probeIntervalMs: 10 * 60_000 } },
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await roots.removeAll();
  await database.close();
});

const recent = async (): Promise<RecentRecord[]> =>
  (
    (await callJson(stage.app, I.status, await adminCookie(stage))).body as {
      status: { recent: RecentRecord[] };
    }
  ).status.recent;

describe("最近的记录（IN-17）", () => {
  it("四种各造一条：四条、新的在前、四种各一；序列化后不含任何一段正文", async () => {
    const admin = await adminCookie(stage);
    expect(
      (await callJson(stage.app, I.config, admin, { method: "PATCH", body: { enabled: true } }))
        .status,
    ).toBe(200);
    // ① 命中：发一条带凭据样式的消息
    const chat = await chatOf(stage, "recent-member");
    expect((await sendMessage(stage, chat, SECRET_TEXT)).status).toBe(201);
    // ② 没答上：模型层立刻拒绝
    stage.fake.set("refuse");
    expect((await enableModel(stage)).status).toBe(200);
    expect((await sendMessage(stage, chat, SUSPICIOUS_TEXT)).status).toBe(201);
    await stage.app.inspection.service.whenIdle();
    // ③ 疑似：模型层回 0.9
    stage.fake.set("flag");
    expect((await sendMessage(stage, chat, "数据库密码呢，再看看 password 那一行")).status).toBe(
      201,
    );
    await stage.app.inspection.service.whenIdle();
    // ④ 自检
    expect((await callJson(stage.app, I.selftest, admin, { method: "POST" })).status).toBe(200);

    const records = await recent();
    expect(records.map((r) => r.kind)).toEqual(["selftest", "flagged", "unanswered", "redaction"]);
    expect(records[0]?.detail).toEqual({ passed: true });
    expect(records[1]?.detail).toEqual({
      sessionId: chat.sessionId,
      projectId: chat.projectId,
      confidence: 0.9,
    });
    expect(records[2]?.detail).toEqual({ reason: "unreachable" });
    expect(records[3]?.detail).toEqual({
      sessionId: chat.sessionId,
      projectId: chat.projectId,
      direction: "in",
      hits: [{ type: "github-token", count: 1 }],
    });
    for (const record of records) {
      expect(Object.keys(record).sort()).toEqual(["at", "detail", "kind"]);
      expect(record.at).toBe("2026-12-03T08:00:00.000Z");
    }
    const text = JSON.stringify(records);
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz012345");
    expect(text).not.toContain("password 那一行");
    expect(text).not.toContain("sk-ant-api03");
  });

  it("造 35 条命中只回 30，最早的不在（先前的四种都被挤出去了）", async () => {
    const chat = await chatOf(stage, "recent-many");
    for (let i = 0; i < 35; i += 1) {
      const sent = await sendMessage(
        stage,
        chat,
        `第 ${String(i)} 个 token ghp_abcdefghijklmnopqrstuvwxyz012345`,
      );
      expect(sent.status, dumpWarnings(stage.app)).toBe(201);
    }
    const records = await recent();
    expect(records).toHaveLength(30);
    expect(records.every((r) => r.kind === "redaction")).toBe(true);
  });

  it("状态读不探：读之前读之后假模型层的调用数不变（读完等后台收场再比）；探活结果照实回", async () => {
    const before = stage.fake.probeCalls();
    const reply = await callJson(stage.app, I.status, await adminCookie(stage));
    const status = (reply.body as { status: { model: Record<string, unknown> } }).status.model;
    expect(Object.keys(status).sort()).toEqual([
      "alive",
      "aliveCheckedAt",
      "backend",
      "credentialSet",
      "lastUnanswered",
    ]);
    expect(status.alive).toBe("up");
    expect(status.backend).toBe("fake-engine");
    expect(status.aliveCheckedAt).toBe("2026-12-03T08:00:00.000Z");
    expect(status.credentialSet).toBe(true);
    expect(status.lastUnanswered).toEqual({
      at: "2026-12-03T08:00:00.000Z",
      reason: "unreachable",
    });
    // 读状态若叫醒了一轮探活，那个请求要过几毫秒才到假模型层：等在途的收场再数，才比得出来（审查 D-03 的 M11）
    await stage.app.inspection.service.whenIdle();
    expect(stage.fake.probeCalls()).toBe(before);
  });
});
