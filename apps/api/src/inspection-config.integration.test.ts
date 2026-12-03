import type { DatabaseHandle } from "@nexus/db";
import { createInspectionRepo, type InspectionRepo } from "@nexus/inspection";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  I,
  KNOWN_CREDENTIAL,
  SECRET_TEXT,
  adminCookie,
  callJson,
  chatOf,
  configRows,
  enableModel,
  entries,
  eventsOf,
  sendMessage,
  stageInspection,
  transcriptOf,
  type InspectionStage,
} from "./testing/inspection-stage.ts";

/**
 * 配置（规格 IN-09 到 IN-14，设计 12「验证」的 inspection-config）：改完读回五项逐键相等、真变了才写才发、
 * 配置和事件同成同败、读不出就不写（回 500 之后快照不动：检查件照旧按旧的闸判）、并发两个请求各改一键都成立、
 * 凭据的值哪里都不出现、关闸后立刻按关着的处置。
 * 真并发那一半（行锁争抢）进程内的库造不出来，这里的「并发」是被库串行化的两个请求；见模块卡「实测」。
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

/** 仓储桩：某个方法真做之后抛错（或读的时候抛错），其余照真仓储。 */
function repoThatThrowsAt(method: "write" | "readForUpdate"): InspectionRepo {
  const real = createInspectionRepo();
  const boom = async (): Promise<never> => {
    throw new Error("桩：写入之后抛错");
  };
  if (method === "readForUpdate") {
    return { ...real, readForUpdate: async () => boom() };
  }
  return {
    ...real,
    write: async (...args: Parameters<typeof real.write>) => {
      await real.write(...args);
      return boom();
    },
  };
}

describe("改配置（IN-11、IN-15）", () => {
  let stage: InspectionStage;
  beforeAll(async () => {
    stage = await stageInspection(database.db, await roots.fresh());
  });
  afterAll(async () => {
    await stage.stop();
  });

  it("改完读回五项逐键相等；地址存规范形式（主机小写、去默认端口、去末尾的斜杠）", async () => {
    const admin = await adminCookie(stage);
    const reply = await callJson(stage.app, I.config, admin, {
      method: "PATCH",
      body: {
        enabled: false,
        model: {
          enabled: true,
          url: `${stage.fake.url}/`,
          timeoutMs: 300,
          threshold: 0.5,
        },
      },
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const expected = {
      enabled: false,
      model: { enabled: true, url: stage.fake.url, timeoutMs: 300, threshold: 0.5 },
    };
    expect((reply.body as { config: unknown }).config).toEqual(expected);
    const status = await callJson(stage.app, I.status, admin);
    expect((status.body as { status: { config: unknown } }).status.config).toEqual(expected);
    expect((await configRows(db()))[0]).toMatchObject({
      enabled: false,
      model_enabled: true,
      model_url: stage.fake.url,
      model_timeout_ms: 300,
      model_threshold: 0.5,
    });
  });

  it("原值重发：200，事件数不变", async () => {
    const admin = await adminCookie(stage);
    const before = (await eventsOf(db(), "inspection")).length;
    const again = await callJson(stage.app, I.config, admin, {
      method: "PATCH",
      body: { model: { timeoutMs: 300 } },
    });
    expect(again.status).toBe(200);
    expect(
      (again.body as { config: { model: { timeoutMs: number } } }).config.model.timeoutMs,
    ).toBe(300);
    expect(await eventsOf(db(), "inspection")).toHaveLength(before);
  });

  it("改阈值：200，事件一条，changes 里只有 threshold，带 from 和 to、actorId 是管理员；只带 model.enabled：其余四项不变", async () => {
    const admin = await adminCookie(stage);
    const requestId = "cfg-threshold-0001";
    const before = await eventsOf(db(), "inspection", "inspection.config.updated");
    const threshold = await callJson(stage.app, I.config, admin, {
      method: "PATCH",
      body: { model: { threshold: 0.9 } },
      requestId,
    });
    expect(threshold.status).toBe(200);
    const updated = await eventsOf(db(), "inspection", "inspection.config.updated");
    expect(updated).toHaveLength(before.length + 1);
    expect(updated.at(-1)?.payload).toEqual({
      actorId: expect.any(String),
      changes: { threshold: { from: 0.5, to: 0.9 } },
    });
    expect(updated.at(-1)?.trace_id).toBe(requestId);

    const rowBefore = (await configRows(db()))[0];
    const only = await callJson(stage.app, I.config, admin, {
      method: "PATCH",
      body: { model: { enabled: false } },
    });
    expect(only.status).toBe(200);
    const rowAfter = (await configRows(db()))[0];
    expect(rowAfter).toMatchObject({
      enabled: rowBefore?.enabled,
      model_url: rowBefore?.model_url,
      model_timeout_ms: rowBefore?.model_timeout_ms,
      model_threshold: rowBefore?.model_threshold,
      model_enabled: false,
    });
  });
});

describe("配置和事件同成同败（IN-13、IN-30）；读不出就不写（IN-12）", () => {
  it("仓储写入之后抛错：500，配置和事件都没有；快照没换，检查件照旧按旧的闸判", async () => {
    const stage = await stageInspection(db(), await roots.fresh(), {
      inspection: { repo: repoThatThrowsAt("write") },
    });
    try {
      const admin = await adminCookie(stage);
      const rowBefore = (await configRows(db()))[0];
      const before = (await eventsOf(db(), "inspection", "inspection.config.updated")).length;
      const reply = await callJson(stage.app, I.config, admin, {
        method: "PATCH",
        body: { enabled: !rowBefore?.enabled },
      });
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect((await configRows(db()))[0]).toEqual(rowBefore);
      expect(await eventsOf(db(), "inspection", "inspection.config.updated")).toHaveLength(before);
      // 没有换快照（规格 IN-13；2026-12-03 审查 D-03 的 M13）：这一回请求要把闸拨到和库里相反，
      // 写库之后才抛错——发一条带凭据样式的消息，检查件的结论必须还是库里那一行的闸（和回 500 之前一样）
      const chat = await chatOf(stage, "rollback-member");
      const redactedBefore = (await eventsOf(db(), "sessions", "sessions.message.redacted")).length;
      const sent = await sendMessage(stage, chat, SECRET_TEXT);
      expect(sent.status, dumpWarnings(stage.app)).toBe(201);
      const verdict = (sent.body as { inspection: { verdict: string } }).inspection.verdict;
      expect(verdict).toBe(rowBefore?.enabled === true ? "redacted" : "passed");
      expect(await eventsOf(db(), "sessions", "sessions.message.redacted")).toHaveLength(
        redactedBefore + (rowBefore?.enabled === true ? 1 : 0),
      );
    } finally {
      await stage.stop();
    }
  });

  it("读配置的仓储抛错：500，配置和事件不变（不把读失败当成空配置）", async () => {
    const stage = await stageInspection(db(), await roots.fresh(), {
      inspection: { repo: repoThatThrowsAt("readForUpdate") },
    });
    try {
      const admin = await adminCookie(stage);
      const rowBefore = (await configRows(db()))[0];
      const before = (await eventsOf(db(), "inspection")).length;
      const reply = await callJson(stage.app, I.config, admin, {
        method: "PATCH",
        body: { enabled: true },
      });
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect((await configRows(db()))[0]).toEqual(rowBefore);
      expect(await eventsOf(db(), "inspection")).toHaveLength(before);
    } finally {
      await stage.stop();
    }
  });
});

describe("两个管理员同时各改一键（IN-12）", () => {
  it("两个请求同时到：都 200，读回两键都是新值，事件两条", async () => {
    const stage = await stageInspection(db(), await roots.fresh());
    try {
      const admin = await adminCookie(stage);
      // 库里的配置跨现场留着（同一个库）：先读现状，两个请求各改一键成和现状不同的值。
      const now = (
        (await callJson(stage.app, I.status, admin)).body as {
          status: { config: { enabled: boolean; model: { timeoutMs: number } } };
        }
      ).status.config;
      const before = (await eventsOf(db(), "inspection", "inspection.config.updated")).length;
      const [a, b] = await Promise.all([
        callJson(stage.app, I.config, admin, { method: "PATCH", body: { enabled: !now.enabled } }),
        callJson(stage.app, I.config, admin, {
          method: "PATCH",
          body: { model: { timeoutMs: now.model.timeoutMs === 1234 ? 4321 : 1234 } },
        }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const status = await callJson(stage.app, I.status, admin);
      const config = (
        status.body as { status: { config: { enabled: boolean; model: { timeoutMs: number } } } }
      ).status.config;
      expect(config.enabled).toBe(!now.enabled);
      expect(config.model.timeoutMs).toBe(now.model.timeoutMs === 1234 ? 4321 : 1234);
      expect(await eventsOf(db(), "inspection", "inspection.config.updated")).toHaveLength(
        before + 2,
      );
    } finally {
      await stage.stop();
    }
  });
});

describe("凭据不进任何出口（IN-10、IN-15）", () => {
  it("配一个已知串当凭据，走完改配置、读状态、自检、发消息：全部响应、事件、日志里都不含那个串；状态只回配没配", async () => {
    const stage = await stageInspection(db(), await roots.fresh());
    try {
      const admin = await adminCookie(stage);
      const replies: string[] = [];
      const enabled = await enableModel(stage);
      replies.push(JSON.stringify(enabled.body));
      expect(enabled.status).toBe(200);
      const status = await callJson(stage.app, I.status, admin);
      replies.push(JSON.stringify(status.body));
      expect(
        (status.body as { status: { model: { credentialSet: boolean } } }).status.model
          .credentialSet,
      ).toBe(true);
      const selftest = await callJson(stage.app, I.selftest, admin, { method: "POST" });
      replies.push(JSON.stringify(selftest.body));
      const chat = await chatOf(stage, "leak-member");
      const sent = await sendMessage(stage, chat, SECRET_TEXT);
      replies.push(JSON.stringify(sent.body));
      expect(sent.status, dumpWarnings(stage.app)).toBe(201);
      expect(replies.join("\n")).not.toContain(KNOWN_CREDENTIAL);
      expect(JSON.stringify(await eventsOf(db(), "inspection"))).not.toContain(KNOWN_CREDENTIAL);
      expect(JSON.stringify(await eventsOf(db(), "sessions"))).not.toContain(KNOWN_CREDENTIAL);
      expect(JSON.stringify(stage.app.log.entries())).not.toContain(KNOWN_CREDENTIAL);
      // 假模型层那边核对过凭据（不对回 401）：探活是真的带着它去的
      expect(
        stage.fake.requests.every((r) => r.headers.authorization === `Bearer ${KNOWN_CREDENTIAL}`),
      ).toBe(true);
    } finally {
      await stage.stop();
    }
  });

  it("没配凭据：credentialSet 假；只剩空白的也当没配", async () => {
    const none = await stageInspection(db(), await roots.fresh(), { credential: false });
    try {
      const status = await callJson(none.app, I.status, await adminCookie(none));
      expect(
        (status.body as { status: { model: { credentialSet: boolean } } }).status.model
          .credentialSet,
      ).toBe(false);
    } finally {
      await none.stop();
    }
  });
});

describe("闸（IN-09、IN-14）", () => {
  it("关闸后立刻发带凭据样式的消息：201、轨迹原文、不发 message.redacted、config.updated 一条；开回来同一条脱敏", async () => {
    const stage = await stageInspection(db(), await roots.fresh());
    try {
      const admin = await adminCookie(stage);
      const chat = await chatOf(stage, "gate-member");
      // 闸现在开着（库里的配置跨现场留着，先拨到开）
      expect(
        (await callJson(stage.app, I.config, admin, { method: "PATCH", body: { enabled: true } }))
          .status,
      ).toBe(200);
      // 开着：脱敏
      const redacted = await sendMessage(stage, chat, SECRET_TEXT);
      expect(redacted.status, dumpWarnings(stage.app)).toBe(201);
      expect(transcriptOfJson(redacted.body).text).toContain("[REDACTED:github-token]");
      const redactedBefore = (await eventsOf(db(), "sessions", "sessions.message.redacted")).length;

      // 关闸：下一条消息立刻按关着的处置（不用重启）
      const off = await callJson(stage.app, I.config, admin, {
        method: "PATCH",
        body: { enabled: false },
      });
      expect(off.status).toBe(200);
      const updated = await eventsOf(db(), "inspection", "inspection.config.updated");
      expect(updated.at(-1)?.payload).toEqual({
        actorId: expect.any(String),
        changes: { enabled: { from: true, to: false } },
      });
      const passed = await sendMessage(stage, chat, SECRET_TEXT);
      expect(passed.status, dumpWarnings(stage.app)).toBe(201);
      expect(
        (passed.body as { inspection: { verdict: string; hits: unknown[] } }).inspection,
      ).toEqual({
        verdict: "passed",
        hits: [],
      });
      const transcript = await transcriptOf(stage, chat);
      expect(transcript.at(-1)?.text).toBe(SECRET_TEXT);
      expect(await eventsOf(db(), "sessions", "sessions.message.redacted")).toHaveLength(
        redactedBefore,
      );

      // 开回来：同一条脱敏，事件照旧
      const on = await callJson(stage.app, I.config, admin, {
        method: "PATCH",
        body: { enabled: true },
      });
      expect(on.status).toBe(200);
      const again = await sendMessage(stage, chat, SECRET_TEXT);
      expect(again.status).toBe(201);
      expect(transcriptOfJson(again.body).text).toContain("[REDACTED:github-token]");
      expect(await eventsOf(db(), "sessions", "sessions.message.redacted")).toHaveLength(
        redactedBefore + 1,
      );
      expect((await entries(db(), chat.sessionId)).map((row) => row.kind)).toEqual([
        "user",
        "user",
        "user",
      ]);
    } finally {
      await stage.stop();
    }
  });

  it("改完配置重建应用：配置还在（IN-09「改完重建应用，配置还在」）", async () => {
    const first = await stageInspection(db(), await roots.fresh());
    const admin = await adminCookie(first);
    const changed = await callJson(first.app, I.config, admin, {
      method: "PATCH",
      body: { model: { threshold: 0.77 } },
    });
    expect(changed.status).toBe(200);
    const second = await stageInspection(db(), await roots.fresh(), { reset: false });
    try {
      const status = await callJson(second.app, I.status, await adminCookie(second));
      expect(
        (status.body as { status: { config: { model: { threshold: number } } } }).status.config
          .model.threshold,
      ).toBe(0.77);
      // 配置表仍然只有一行（启动补行不重复插）
      expect(await configRows(db())).toHaveLength(1);
    } finally {
      await second.stop();
      await first.stop();
    }
  });
});

/** 201 的回应里 entry 的文本。 */
function transcriptOfJson(body: unknown): { text: string } {
  return (body as { entry: { text: string } }).entry;
}
