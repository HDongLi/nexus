import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  I,
  KNOWN_CREDENTIAL,
  adminCookie,
  callJson,
  enableModel,
  stageInspection,
  type InspectionStage,
} from "./testing/inspection-stage.ts";

/**
 * 探活（规格 IN-16、IN-27 的探活半边，IN-35 的关停；设计 12「验证」的 inspection-probe）：假定时器、假模型层。
 * 开着每 60 秒一轮、拒绝 down、正常 up 带自报的引擎名、没配地址或凭据不约、读状态不探、代理环境变量指向不存在的地址照样通、
 * 关停后定时器队列空。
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

const modelOf = async (stage: InspectionStage): Promise<Record<string, unknown>> =>
  (
    (await callJson(stage.app, I.status, await adminCookie(stage))).body as {
      status: { model: Record<string, unknown> };
    }
  ).status.model;

describe("探活（IN-16）", () => {
  it("开着：启动后第一轮马上跑，之后每 60 秒一轮；up、自报的引擎名、探活的时刻", async () => {
    const stage = await stageInspection(db(), await roots.fresh());
    try {
      // 没配模型层：一次都不探，定时器队列是空的
      expect(stage.fake.probeCalls()).toBe(0);
      expect(stage.timers.pendingCount()).toBe(0);
      expect((await enableModel(stage)).status).toBe(200);
      await stage.app.inspection.service.whenIdle();
      expect(stage.fake.probeCalls(), dumpWarnings(stage.app)).toBe(1);
      // 每轮结束之后约下一轮：此刻约着一只（60 秒后的）
      expect(stage.timers.pendingCount()).toBe(1);
      await stage.advance(59_999);
      expect(stage.fake.probeCalls()).toBe(1);
      await stage.advance(1);
      expect(stage.fake.probeCalls()).toBe(2);
      await stage.advance(60_000);
      expect(stage.fake.probeCalls()).toBe(3);
      const model = await modelOf(stage);
      expect(model.alive).toBe("up");
      expect(model.backend).toBe("fake-engine");
      expect(model.aliveCheckedAt).toBe("2026-12-03T08:02:00.000Z");
      // 探活带的是 Bearer 凭据
      expect(stage.fake.requests.every((r) => r.path === "/v1/models" && r.method === "GET")).toBe(
        true,
      );
    } finally {
      await stage.stop();
    }
  });

  it("假模型层拒绝：down、引擎名空串；凭据不对（401）也是 down，另记一行警告", async () => {
    const refused = await stageInspection(db(), await roots.fresh(), {
      fake: { probeStatus: 500 },
    });
    try {
      await enableModel(refused);
      await refused.app.inspection.service.whenIdle();
      expect(await modelOf(refused)).toMatchObject({
        alive: "down",
        backend: "",
        aliveCheckedAt: "2026-12-03T08:00:00.000Z",
      });
    } finally {
      await refused.stop();
    }
    const unauthorized = await stageInspection(db(), await roots.fresh(), {
      fake: { probeStatus: 401 },
    });
    try {
      await enableModel(unauthorized);
      await unauthorized.app.inspection.service.whenIdle();
      expect((await modelOf(unauthorized)).alive).toBe("down");
      const warnings = unauthorized.app.log.entries().filter((e) => e.level === 40);
      expect(
        warnings.some((e) => String(e.msg).includes("拒绝了凭据")),
        JSON.stringify(warnings),
      ).toBe(true);
      expect(JSON.stringify(warnings)).not.toContain("Bearer");
    } finally {
      await unauthorized.stop();
    }
  });

  it("探活被拒（假模型层认的是另一枚凭据，回 401）：那一行警告里没有凭据，全部级别的日志里都没有", async () => {
    // 平台配的是已知串，假模型层却被拨成只认另一枚：探活带着已知串去、被 401 拒回来，走的是「凭据被拒」那条警告
    // （规格 IN-10；2026-12-03 审查 D-03 的 M12：那行警告若带上凭据，只有走这条现场才搜得出来）
    const other = "another-inspection-credential-5b82d1";
    const stage = await stageInspection(db(), await roots.fresh(), { fake: { credential: other } });
    try {
      await enableModel(stage);
      await stage.app.inspection.service.whenIdle();
      expect(await modelOf(stage)).toMatchObject({ alive: "down", credentialSet: true });
      const logs = stage.app.log.entries();
      const warnings = logs.filter((e) => e.level === 40);
      expect(
        warnings.some((e) => String(e.msg).includes("拒绝了凭据")),
        JSON.stringify(logs),
      ).toBe(true);
      expect(JSON.stringify(logs)).not.toContain(KNOWN_CREDENTIAL);
      expect(JSON.stringify(logs)).not.toContain(other);
    } finally {
      await stage.stop();
    }
  });

  it("探活挂起：至多等 2 秒，到点记 down", async () => {
    const stage = await stageInspection(db(), await roots.fresh(), { fake: { probeHang: true } });
    try {
      await enableModel(stage);
      // 等请求真的发出去（挂起中），再拨到 2 秒
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stage.fake.probeCalls()).toBe(1);
      await stage.advance(2_000);
      expect((await modelOf(stage)).alive).toBe("down");
    } finally {
      await stage.stop();
    }
  });

  it("没配地址、没配凭据：定时器队列空、alive 是 unknown；读状态时调用数是 0", async () => {
    const noCredential = await stageInspection(db(), await roots.fresh(), { credential: false });
    try {
      await enableModel(noCredential);
      expect(noCredential.timers.pendingCount()).toBe(0);
      expect(await modelOf(noCredential)).toMatchObject({
        alive: "unknown",
        credentialSet: false,
        aliveCheckedAt: "",
      });
      expect(noCredential.fake.probeCalls()).toBe(0);
    } finally {
      await noCredential.stop();
    }
    const noUrl = await stageInspection(db(), await roots.fresh());
    try {
      const admin = await adminCookie(noUrl);
      expect(
        (
          await callJson(noUrl.app, I.config, admin, {
            method: "PATCH",
            body: { model: { enabled: true } },
          })
        ).status,
      ).toBe(200);
      expect(noUrl.timers.pendingCount()).toBe(0);
      expect((await modelOf(noUrl)).alive).toBe("unknown");
      expect(noUrl.fake.probeCalls()).toBe(0);
    } finally {
      await noUrl.stop();
    }
  });

  it("把代理环境变量指向一个不存在的地址：假模型层照样通、探活照样 up", async () => {
    const saved = {
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      NO_PROXY: process.env.NO_PROXY,
    };
    process.env.HTTP_PROXY = "http://127.0.0.1:9";
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    process.env.NO_PROXY = "";
    const stage = await stageInspection(db(), await roots.fresh());
    try {
      await enableModel(stage);
      await stage.app.inspection.service.whenIdle();
      expect(await modelOf(stage)).toMatchObject({ alive: "up", backend: "fake-engine" });
    } finally {
      await stage.stop();
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("改了开关立刻叫醒一轮、只改阈值不叫醒；关掉或清空地址后不再约，上一轮的结果复位成 unknown", async () => {
    const stage = await stageInspection(db(), await roots.fresh());
    try {
      const admin = await adminCookie(stage);
      await enableModel(stage);
      await stage.app.inspection.service.whenIdle();
      expect(stage.fake.probeCalls()).toBe(1);
      expect(await modelOf(stage)).toMatchObject({ alive: "up", backend: "fake-engine" });
      // 只改阈值：不叫醒
      await callJson(stage.app, I.config, admin, {
        method: "PATCH",
        body: { model: { threshold: 0.9 } },
      });
      await stage.app.inspection.service.whenIdle();
      expect(stage.fake.probeCalls()).toBe(1);
      // 关掉模型层：立刻重估，不再约
      await callJson(stage.app, I.config, admin, {
        method: "PATCH",
        body: { model: { enabled: false } },
      });
      await stage.app.inspection.service.whenIdle();
      expect(stage.timers.pendingCount()).toBe(0);
      expect(stage.fake.probeCalls()).toBe(1);
      // 不该探了：上一轮的 up 不留着（规格 IN-16「没开：不探，alive 是 unknown」；2026-12-03 审查 D-02）
      expect(await modelOf(stage)).toEqual({
        alive: "unknown",
        backend: "",
        aliveCheckedAt: "",
        credentialSet: true,
        lastUnanswered: null,
      });
      // 开回来：不等节拍，立刻探一轮
      await callJson(stage.app, I.config, admin, {
        method: "PATCH",
        body: { model: { enabled: true } },
      });
      await stage.app.inspection.service.whenIdle();
      expect(stage.fake.probeCalls()).toBe(2);
      expect(stage.timers.pendingCount()).toBe(1);
      expect(await modelOf(stage)).toMatchObject({ alive: "up", backend: "fake-engine" });
      // 清空地址：同样不再约，结果复位
      const cleared = await callJson(stage.app, I.config, admin, {
        method: "PATCH",
        body: { model: { url: "" } },
      });
      expect(cleared.status).toBe(200);
      await stage.app.inspection.service.whenIdle();
      expect(stage.timers.pendingCount()).toBe(0);
      expect(stage.fake.probeCalls()).toBe(2);
      expect(await modelOf(stage)).toMatchObject({
        alive: "unknown",
        backend: "",
        aliveCheckedAt: "",
      });
    } finally {
      await stage.stop();
    }
  });

  it("关停：定时器队列空、不再探；之后改配置也不叫醒", async () => {
    const stage = await stageInspection(db(), await roots.fresh());
    await enableModel(stage);
    await stage.app.inspection.service.whenIdle();
    expect(stage.timers.pendingCount()).toBe(1);
    await stage.app.inspection.service.shutdown();
    expect(stage.timers.pendingCount()).toBe(0);
    expect(stage.app.inspection.service.state()).toMatchObject({
      stopping: true,
      scheduled: false,
      pendingTimers: 0,
    });
    const calls = stage.fake.probeCalls();
    await stage.advance(120_000);
    expect(stage.fake.probeCalls()).toBe(calls);
    await callJson(stage.app, I.config, await adminCookie(stage), {
      method: "PATCH",
      body: { model: { enabled: false } },
    });
    await callJson(stage.app, I.config, await adminCookie(stage), {
      method: "PATCH",
      body: { model: { enabled: true } },
    });
    await stage.advance(120_000);
    expect(stage.fake.probeCalls()).toBe(calls);
    expect(stage.timers.pendingCount()).toBe(0);
    await stage.stop();
  });
});
