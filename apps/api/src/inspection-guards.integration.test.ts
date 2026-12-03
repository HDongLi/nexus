import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  I,
  adminCookie,
  callJson,
  configRows,
  eventCount,
  fieldOf,
  issuesOf,
  memberCookie,
  stageInspection,
  type InspectionStage,
} from "./testing/inspection-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 形状不合、旧路径、只给管理员（规格 IN-02、IN-03、IN-05，设计 12「验证」的 inspection-guards）。
 * 带 mode、带 key、model 里带 name、地址是 ftp://、地址带 ?x=1、阈值是 0、阈值是 1、超时是 50、什么都不带的补丁，各回 400
 * 且 details.issues 点名字段；配置行和事件不变。三个旧路径各 404。三条路由各打未登录（401）、非管理员（403）。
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

describe("三条路由只给管理员（IN-05）", () => {
  it("未登录 401 auth_required；登录了但不是管理员 403 auth_forbidden；三条都是", async () => {
    const routes: Array<[string, string, unknown]> = [
      [I.status, "GET", undefined],
      [I.config, "PATCH", { enabled: false }],
      [I.selftest, "POST", undefined],
    ];
    const member = await memberCookie(stage);
    const before = await eventCount(db());
    for (const [path, method, body] of routes) {
      const anonymous = await callJson(stage.app, path, undefined, { method, body });
      expect(anonymous.status, `${method} ${path}`).toBe(401);
      expect(anonymous.error?.code).toBe("auth_required");
      const forbidden = await callJson(stage.app, path, member, { method, body });
      expect(forbidden.status, `${method} ${path}`).toBe(403);
      expect(forbidden.error?.code).toBe("auth_forbidden");
      expect(forbidden.error?.requestId).toBe(forbidden.requestId);
    }
    // 被拦下的请求什么都不动：配置行还是缺省、事件表没有新行。
    const rows = await configRows(db());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ enabled: true, model_enabled: false, model_url: "" });
    expect(await eventCount(db())).toBe(before);
  });

  it("管理员三条都通：状态 200、自检 200、改配置 200", async () => {
    const admin = await adminCookie(stage);
    expect((await callJson(stage.app, I.status, admin)).status).toBe(200);
    expect((await callJson(stage.app, I.selftest, admin, { method: "POST" })).status).toBe(200);
    expect(
      (await callJson(stage.app, I.config, admin, { method: "PATCH", body: { threshold: 0.9 } }))
        .status,
    ).toBe(400);
    expect(
      (
        await callJson(stage.app, I.config, admin, {
          method: "PATCH",
          body: { model: { threshold: 0.9 } },
        })
      ).status,
    ).toBe(200);
  });
});

describe("形状不合回 400 invalid_request，不写库、不发事件（IN-02）", () => {
  it.each([
    ["带 mode", { mode: "redact", enabled: true }, "", "mode"],
    ["带 key", { key: "x", enabled: true }, "", "key"],
    ["带 credential", { credential: "x" }, "", "credential"],
    ["model 里带 name", { model: { name: "m" } }, "model", "name"],
    ["地址是 ftp://", { model: { url: "ftp://x" } }, "model.url", ""],
    ["地址带 ?x=1", { model: { url: "http://model.example.test/?x=1" } }, "model.url", ""],
    ["地址带账号口令", { model: { url: "http://u:p@model.example.test/" } }, "model.url", ""],
    ["阈值是 0", { model: { threshold: 0 } }, "model.threshold", ""],
    ["阈值是 1", { model: { threshold: 1 } }, "model.threshold", ""],
    ["超时是 50", { model: { timeoutMs: 50 } }, "model.timeoutMs", ""],
    ["超时不是整数", { model: { timeoutMs: 100.5 } }, "model.timeoutMs", ""],
    ["闸不是布尔", { enabled: "no" }, "enabled", "enabled"],
    ["什么都不带", {}, "", ""],
    ["带了 model 但里面是空的", { model: {} }, "model", ""],
  ] as const)("：%s → 400，点名字段 %j", async (_name, body, field, named) => {
    const admin = await adminCookie(stage);
    const before = await eventCount(db());
    const rowBefore = (await configRows(db()))[0];
    const reply = await callJson(stage.app, I.config, admin, { method: "PATCH", body });
    expect(reply.status, JSON.stringify(reply.body)).toBe(400);
    expect(reply.error?.code).toBe("invalid_request");
    expect(reply.error?.details).toBeDefined();
    // 多出来的键 zod 记在根上、话里带着键名；别的按路径点名。页面据路径把人话挨到字段旁，认不出路径的照那句转述。
    expect(fieldOf(reply), issuesOf(reply)).toBe(field);
    if (named !== undefined && named !== "") expect(issuesOf(reply)).toContain(named);
    expect(await configRows(db())).toEqual([rowBefore]);
    expect(await eventCount(db())).toBe(before);
  });

  it("自检和状态没有请求体这一说：带了也不读，照常 200", async () => {
    const admin = await adminCookie(stage);
    const selftest = await callJson(stage.app, I.selftest, admin, {
      method: "POST",
      body: { samples: ["x"] },
    });
    expect(selftest.status).toBe(200);
    expect(
      (selftest.body as { selftest?: { samples?: unknown[] } }).selftest?.samples,
    ).toHaveLength(2);
  });
});

describe("旧路径不保留（IN-03）", () => {
  it("/api/security/status、/api/security/config、/api/security/selftest 各回 404 not_found（带了管理员的登录也一样）", async () => {
    const admin = await adminCookie(stage);
    for (const [path, method] of [
      ["/api/security/status", "GET"],
      ["/api/security/config", "PATCH"],
      ["/api/security/selftest", "POST"],
    ] as const) {
      const reply = await callJson(stage.app, path, admin, {
        method,
        body: method === "PATCH" ? { enabled: false } : undefined,
      });
      expect(reply.status, `${method} ${path}`).toBe(404);
      expect(reply.error?.code).toBe("not_found");
    }
  });
});
