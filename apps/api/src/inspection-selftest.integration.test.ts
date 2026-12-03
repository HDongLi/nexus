import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  I,
  adminCookie,
  callJson,
  enableModel,
  eventsOf,
  stageInspection,
  type InspectionStage,
} from "./testing/inspection-stage.ts";

/**
 * 自检（规格 IN-18、IN-19、IN-20；设计 12「验证」的 inspection-selftest）：两条样例过规则层、不调模型层；
 * 关闸后 passed 仍真、gateEnabled 假；自检两次事件两条、键集合一致、不含样例原文，最近记录多两条 selftest。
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

interface Selftest {
  passed: boolean;
  gateEnabled: boolean;
  samples: Array<{
    tag: string;
    changed: boolean;
    hits: Array<{ type: string; count: number }>;
    text: string;
  }>;
}

const run = async (): Promise<Selftest> =>
  (
    (await callJson(stage.app, I.selftest, await adminCookie(stage), { method: "POST" })).body as {
      selftest: Selftest;
    }
  ).selftest;

describe("自检（IN-18、IN-19、IN-20）", () => {
  it("闸开着：passed 真，第一条 changed 真且 hits 有类型和次数、text 含 [REDACTED:，第二条原样；gateEnabled 真", async () => {
    const admin = await adminCookie(stage);
    expect(
      (await callJson(stage.app, I.config, admin, { method: "PATCH", body: { enabled: true } }))
        .status,
    ).toBe(200);
    // 模型层配齐了也不调它
    await enableModel(stage);
    await stage.app.inspection.service.whenIdle();
    const probes = stage.fake.probeCalls();
    const result = await run();
    expect(result.passed).toBe(true);
    expect(result.gateEnabled).toBe(true);
    expect(result.samples).toHaveLength(2);
    const [credential, discussion] = result.samples;
    expect(credential?.tag).toBe("credential");
    expect(credential?.changed).toBe(true);
    expect(credential?.hits).toEqual([{ type: "anthropic-key", count: 1 }]);
    expect(credential?.text).toContain("[REDACTED:");
    expect(credential?.text).not.toContain("sk-ant-api03");
    expect(discussion).toEqual({
      tag: "discussion",
      changed: false,
      hits: [],
      text: "这个 password 字段是不是格式错了？",
    });
    expect(stage.fake.askCalls()).toBe(0);
    expect(stage.fake.probeCalls()).toBe(probes);
  });

  it("关闸后自检：passed 仍真、gateEnabled 假；开回来 gateEnabled 真", async () => {
    const admin = await adminCookie(stage);
    expect(
      (await callJson(stage.app, I.config, admin, { method: "PATCH", body: { enabled: false } }))
        .status,
    ).toBe(200);
    const off = await run();
    expect(off.passed).toBe(true);
    expect(off.gateEnabled).toBe(false);
    expect(
      (await callJson(stage.app, I.config, admin, { method: "PATCH", body: { enabled: true } }))
        .status,
    ).toBe(200);
    expect((await run()).gateEnabled).toBe(true);
  });

  it("自检两次：事件两条、键集合一致、不含样例原文；最近记录里多两条 selftest", async () => {
    const before = (await eventsOf(db(), "inspection", "inspection.selftest.run")).length;
    const recentBefore = (
      (await callJson(stage.app, I.status, await adminCookie(stage))).body as {
        status: { recent: Array<{ kind: string }> };
      }
    ).status.recent.filter((r) => r.kind === "selftest").length;
    await run();
    await run();
    const rows = await eventsOf(db(), "inspection", "inspection.selftest.run");
    expect(rows).toHaveLength(before + 2);
    expect(new Set(rows.map((row) => Object.keys(row.payload).sort().join(","))).size).toBe(1);
    expect(JSON.stringify(rows)).not.toContain("sk-ant-api03");
    expect(JSON.stringify(rows)).not.toContain("password 字段");
    const recent = (
      (await callJson(stage.app, I.status, await adminCookie(stage))).body as {
        status: { recent: Array<{ kind: string }> };
      }
    ).status.recent;
    expect(recent.filter((r) => r.kind === "selftest")).toHaveLength(recentBefore + 2);
    expect(recent[0]?.kind).toBe("selftest");
  });
});
