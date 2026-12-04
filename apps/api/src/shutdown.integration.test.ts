import type { DatabaseHandle } from "@nexus/db";
import { createFakeExecutor } from "@nexus/servers";
import { rm } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Composed } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import { bindingIdOf } from "./testing/deploy-tables.ts";
import { deployed, locationOf, projectOf, readMap } from "./testing/data-map-stage.ts";
import { stageDeploy } from "./testing/deploy-stage.ts";
import { boot, call, clock, createTestDatabase, type TestApp } from "./testing/kit.ts";
import { cannedGit, seedProject, signIn } from "./testing/projects.ts";
import { queueTimers } from "./testing/queue-stage.ts";
import { HANG } from "./testing/servers-reachability-kit.ts";
import { registeredId, waitFor } from "./testing/servers-stage.ts";

/**
 * 平台关停（审查 D-08 第 1 件，2026-11-30 T-0055）：按次序收四个模块、最后关库那一串是组合根的函数 shutdownApp，
 * 这里直接调它，拿掉哪一步都红。关停会关库，这个现场关完就不能用了：所以单开一个库，不和别人共用。
 * 两个模块的定时器接在同一个假队列上：「关停之后队列是空的」数得清。
 */

/** 把四个模块的关停各包一层：先记下名字，再照原样关——断言次序用。类型还是原来那个服务。 */
function recorded(app: TestApp, order: string[]): Composed {
  const wrap = <Service extends { shutdown(): Promise<void> }>(
    name: string,
    service: Service,
  ): Service => ({
    ...service,
    shutdown: async () => {
      order.push(name);
      await service.shutdown();
    },
  });
  return {
    ...app,
    deploy: { ...app.deploy, service: wrap("deploy", app.deploy.service) },
    servers: { ...app.servers, service: wrap("servers", app.servers.service) },
    queue: { ...app.queue, service: wrap("queue", app.queue.service) },
    sessions: { ...app.sessions, service: wrap("sessions", app.sessions.service) },
  };
}

describe("平台关停", () => {
  it("调 shutdownApp：验活的定时器清了、在跑的那一轮中止，探测也停了；按次序收四个模块，最后关库", async () => {
    const own: DatabaseHandle = await createTestDatabase();
    let closed = false;
    const time = clock();
    const timers = queueTimers(time);
    const fake = createFakeExecutor({ now: time.now, timers });
    const app = await boot({
      db: own.db,
      clock: time,
      // 工程是直接种进表的、没有仓库：读最新提交交给桩，不起真 git。
      projects: { git: cannedGit() },
      servers: { executor: fake.executor, timers },
      deploy: { executor: fake.executor, timers },
    });
    let round: Promise<void> | undefined;
    try {
      const chief = await signIn(own.db, app.app, "chief", true);
      const alice = await signIn(own.db, app.app, "alice");
      // 一台会挂起的服务器（验活的第一条命令卡住，直到被中止）、一条启用的绑定（探测才有得约）。
      const serverId = registeredId(
        await call(app.app, "/api/v1/servers", {
          method: "POST",
          cookie: chief.cookie,
          body: { name: "hang" },
        }),
      );
      const set = await call(app.app, `/api/v1/servers/${String(serverId)}/settings`, {
        method: "PUT",
        cookie: chief.cookie,
        body: { connection: HANG, appRoot: "" },
      });
      expect(set.status).toBe(200);
      const project = await seedProject(own.db, {
        slug: "shutdown-proj",
        createdById: alice.user.id,
      });
      bindingIdOf(
        await call(app.app, "/api/v1/bindings", {
          method: "POST",
          cookie: chief.cookie,
          body: { projectId: project.id, serverId },
        }),
      );
      // 关停之前：验活约着（有配了档案的服务器）、探测约着（有启用的绑定）。
      expect(app.servers.keepalive.state()).toEqual({ scheduled: true, running: false });
      expect(app.deploy.service.state()).toEqual({
        inFlight: 0,
        stopping: false,
        probing: false,
        scheduled: true,
      });
      expect(timers.pendingCount()).toBe(2);
      round = app.servers.keepalive.runRound();
      await waitFor("验活的那一条挂起了", () => fake.calls.length === 1);
      expect(app.servers.keepalive.state().running).toBe(true);

      const order: string[] = [];
      await shutdownApp(recorded(app, order), {
        close: async () => {
          order.push("database");
          await own.close();
          closed = true;
        },
      });

      expect(app.servers.keepalive.state(), "验活的定时器清了、在跑的那一轮中止了").toEqual({
        scheduled: false,
        running: false,
      });
      await round;
      expect(timers.pendingCount(), "关停之后定时器队列是空的").toBe(0);
      expect(app.deploy.service.state(), "探测的定时器清了、探测停了").toEqual({
        inFlight: 0,
        stopping: true,
        probing: false,
        scheduled: false,
      });
      expect(order, "发布、服务器、队列、会话，最后才是库").toEqual([
        "deploy",
        "servers",
        "queue",
        "sessions",
        "database",
      ]);
      await expect(own.db.execute(sql`select 1`), "库真的关了").rejects.toThrow();
    } finally {
      // 中间哪一步红了，都先中止挂着的那一轮、再关库，不留挂着的一轮。
      await app.servers.service.shutdown();
      await round;
      if (!closed) await own.close();
    }
  }, 60_000);
});

// 工程文档模块接入组合根之后补的一条（2026-12-03 T-0091，规格 PD-39）：上面那条里它的定时器没接到假队列上，
// 数不到；这里单独把它接上，验关停那一步把它清了。上面那条的断言一条没动。
describe("平台关停：工程文档的清扫", () => {
  it("清扫的定时器接到假队列上：关停之后不挂、没有在跑的一轮，队列是空的", async () => {
    const own: DatabaseHandle = await createTestDatabase();
    let closed = false;
    const time = clock();
    const timers = queueTimers(time);
    const app = await boot({
      db: own.db,
      clock: time,
      projects: { git: cannedGit() },
      projectDocs: { timers },
    });
    try {
      expect(app.projectDocs.service.sweeper.state()).toEqual({ scheduled: true, running: false });
      expect(timers.pendingCount()).toBe(1);
      await shutdownApp(app, {
        close: async () => {
          await own.close();
          closed = true;
        },
      });
      expect(app.projectDocs.service.sweeper.state()).toEqual({
        scheduled: false,
        running: false,
      });
      expect(timers.pendingCount()).toBe(0);
    } finally {
      await app.projectDocs.service.shutdown();
      if (!closed) await own.close();
    }
  }, 60_000);
});

// 数据地图模块接入组合根之后补的一条（2026-12-04 T-0097，规格 DM-31）：上面第一条里它的两个定时轮没接到假队列上，数不到；
// 这里单独把它接上、备一处发成过的绑定，验关停那一步把两只都清了、挂着的那一轮中止。上面两条的断言一条没动。
describe("平台关停：数据地图的两个定时轮", () => {
  it("一轮挂在一条命令上时调 shutdownApp：那一轮中止、这一处什么都不写，两个轮都不再约，队列是空的；数据地图排在发布之后、服务器之前", async () => {
    const own: DatabaseHandle = await createTestDatabase();
    const stage = await stageDeploy(own.db);
    const timers = stage.timers;
    try {
      const spot = await deployed(stage, "sd-map");
      const before = locationOf(
        projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(stage.app.dataMap.measure.state()).toEqual({ scheduled: true, running: false });
      expect(stage.app.dataMap.audit.state()).toEqual({ scheduled: true, running: false });
      stage.dataFake.script.push({ host: spot.host.host, script: "measure", outcome: "hang" });
      const calls = (): number =>
        stage.dataFake.calls.filter(
          (call) => call.script === "measure" && call.host === spot.host.host,
        ).length;
      const round = stage.app.dataMap.measure.runRound();
      await waitFor("量文件的那一条挂起了", () => calls() === 2);
      expect(stage.app.dataMap.measure.state().running).toBe(true);

      // 各模块的关停各包一层记下名字（同上面 recorded 的做法，这里多包数据地图一个）。
      const order: string[] = [];
      const wrap = <Service extends { shutdown(): Promise<void> }>(
        name: string,
        service: Service,
      ): Service => ({
        ...service,
        shutdown: async () => {
          order.push(name);
          await service.shutdown();
        },
      });
      const recorded: Composed = {
        ...stage.app,
        deploy: { ...stage.app.deploy, service: wrap("deploy", stage.app.deploy.service) },
        dataMap: { ...stage.app.dataMap, service: wrap("dataMap", stage.app.dataMap.service) },
        servers: { ...stage.app.servers, service: wrap("servers", stage.app.servers.service) },
        queue: { ...stage.app.queue, service: wrap("queue", stage.app.queue.service) },
        sessions: { ...stage.app.sessions, service: wrap("sessions", stage.app.sessions.service) },
      };
      // 这里不真关库：关停之后还要读一眼那一处没被写（「库真的关了」上面第一条验过了）。
      await shutdownApp(recorded, {
        close: async () => {
          order.push("database");
        },
      });
      await round;
      expect(stage.app.dataMap.measure.state(), "测量轮：定时器清了、在跑的那一轮中止了").toEqual({
        scheduled: false,
        running: false,
      });
      expect(stage.app.dataMap.audit.state(), "审计轮：定时器清了").toEqual({
        scheduled: false,
        running: false,
      });
      expect(timers.pendingCount(), "关停之后定时器队列是空的").toBe(0);
      expect(order.slice(0, 3), "发布、数据地图、服务器").toEqual(["deploy", "dataMap", "servers"]);
      expect(order.at(-1)).toBe("database");
      const after = locationOf(
        projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(after.measuredAt, "中止的那一轮什么都不写").toBe(before.measuredAt);
      expect(after.problem).toBe("");
    } finally {
      // 中间哪一步红了，都先收掉数据地图（中止挂着的那一轮），再收别的（关过的再关一回是空操作）、关库。
      await stage.app.dataMap.service.shutdown();
      await rm(stage.dataDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(stage.projectsRoot, { recursive: true, force: true }).catch(() => undefined);
      await stage.stop().catch(() => undefined);
      await own.close();
    }
  }, 90_000);
});
