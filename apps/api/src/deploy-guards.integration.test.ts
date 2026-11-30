import type { DatabaseHandle, Db } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEPLOY, declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import {
  bindingCount,
  bindingIdOf,
  bindingRow,
  releaseCount,
  releaseIdOf,
} from "./testing/deploy-tables.ts";
import { fresh, ownHost, ready } from "./testing/deploy-flow.ts";
import { seedGroup } from "./testing/people.ts";
import { call, createTestDatabase, type Reply } from "./testing/kit.ts";

/**
 * 发布模块的守门（规格 RL-02、RL-03、RL-05、RL-07、RL-08、RL-27、RL-34）：形状不合、旧路径、看不见回 404、
 * 没有免鉴权的入口、看不看得见只问两个模块的公开判定、看得见的人就能发。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;
/** 一条回应的正文去掉请求号（看不见和不存在的要逐字比，规格 RL-05）。 */
const stripped = (reply: Reply): string =>
  JSON.stringify(reply.body).replace(/"requestId":"[^"]*"/, '""');

describe("形状不合（规格 RL-02）", () => {
  beforeAll(async () => {
    database = await createTestDatabase();
    stage = await stageDeploy(database.db);
  }, 60_000);

  it("查询串、路径参数不合式：一律 400 invalid_request；库、假执行器都没动", async () => {
    const { alice, chief } = stage;
    const { projectId, bindingId } = await ready(stage, "shape");
    const id = releaseIdOf(await alice.release(bindingId));
    await stage.settled();
    const cases: Array<[string, string, unknown]> = [
      ["GET", "/api/v1/bindings?serverId=abc", undefined],
      ["GET", "/api/v1/bindings?projectId=", undefined],
      ["GET", `${DEPLOY.bindings}/${bindingId}/releases/preflight?mode=weird`, undefined],
      ["GET", `${DEPLOY.releases}?status=weird`, undefined],
      ["GET", `${DEPLOY.releases}?cursor=nope`, undefined],
      ["GET", `${DEPLOY.releases}?projectId=${projectId}&serverId=1`, undefined],
      ["GET", `${DEPLOY.log(id)}?after=-1`, undefined],
      ["GET", `${DEPLOY.log(id)}?after=abc`, undefined],
      ["PATCH", DEPLOY.binding("not-a-uuid"), { autoRelease: true }],
      ["POST", `${DEPLOY.binding("not-a-uuid")}/disable`, undefined],
      ["GET", DEPLOY.detail("nope"), undefined],
      ["GET", `${DEPLOY.detail("nope")}/log`, undefined],
      ["POST", DEPLOY.bindings, { projectId, serverId: "nope" }],
      ["POST", DEPLOY.bindings, { projectId, serverId: "00000000-0000-4000-8000-000000000000" }],
    ];
    const before = [await bindingCount(db()), await releaseCount(db())];
    const callsBefore = stage.fake.state.calls.length + stage.base.calls.length;
    for (const [method, path, body] of cases) {
      // 管理员的三条（建、改开关、停用）用管理员打，其余用普通账号：形状不合先于一切，谁来打都是 400。
      const adminOnly =
        method === "PATCH" ||
        (method === "POST" && (path === DEPLOY.bindings || path.endsWith("/disable")));
      const reply = await (adminOnly ? chief : alice).request(path, {
        method,
        ...(body === undefined ? {} : { body }),
      });
      expect(reply.status, `${method} ${path}`).toBe(400);
      expect(reply.error?.code, `${method} ${path}`).toBe("invalid_request");
    }
    expect([await bindingCount(db()), await releaseCount(db())]).toEqual(before);
    expect(stage.fake.state.calls.length + stage.base.calls.length).toBe(callsBefore);
  }, 30_000);

  it("建绑定多带一个键、少带一个键：400，绑定数不变", async () => {
    const { chief } = stage;
    const { projectId, serverId } = await ready(stage, "shape-body");
    const before = await bindingCount(db());
    for (const body of [
      { projectId, serverId, autoRelease: true },
      { projectId, serverId, connection: { user: "deploy", host: "h", port: 22, password: "x" } },
      { projectId },
    ]) {
      const reply = await chief.request(DEPLOY.bindings, { method: "POST", body });
      expect(reply.status).toBe(400);
      expect(await bindingCount(db())).toBe(before);
    }
  }, 30_000);
});

describe("旧路径不保留（规格 RL-03）", () => {
  it("十个旧路径，读和写各回 404 not_found；假执行器没被叫到", async () => {
    const { chief } = stage;
    const paths: Array<[string, string, boolean]> = [
      ["GET", "/api/platform/servers", false],
      ["POST", "/api/platform/servers", true],
      ["GET", "/api/platform/prod-apps", false],
      ["GET", "/api/platform/app-home", false],
      ["POST", "/api/platform/app-deploy", true],
      ["GET", "/api/platform/deploy-log", false],
      ["GET", "/api/platform/servers/fetch-push-key", false],
      ["POST", "/api/projects/demo/release", true],
      ["POST", "/api/projects/demo/release-auto", true],
      ["GET", "/api/projects/demo/migrations/pending", false],
    ];
    const callsBefore = stage.fake.state.calls.length + stage.base.calls.length;
    for (const [method, path, write] of paths) {
      const reply = await chief.request(path, {
        method,
        ...(write ? { body: { project: "demo" } } : {}),
      });
      expect(reply.status, `${method} ${path}`).toBe(404);
      expect(reply.error?.code, `${method} ${path}`).toBe("not_found");
    }
    expect(stage.fake.state.calls.length + stage.base.calls.length).toBe(callsBefore);
  }, 30_000);
});

describe("没有免鉴权的机器入口（规格 RL-07）", () => {
  it("不带账号会话打十二条路由一律 401；带回环地址、旧的时间戳和签名、旧的钩子令牌也一样；库和假执行器都没动", async () => {
    const { projectId, bindingId } = await ready(stage, "anon");
    const id = releaseIdOf(await stage.alice.release(bindingId));
    await stage.settled();
    const serverId = "00000000-0000-4000-8000-000000000000";
    const routes: Array<[string, string, unknown]> = [
      ["GET", DEPLOY.bindings, undefined],
      ["POST", DEPLOY.bindings, { projectId, serverId }],
      ["PATCH", DEPLOY.binding(bindingId), { autoRelease: true }],
      ["POST", DEPLOY.disable(bindingId), undefined],
      ["POST", DEPLOY.enable(bindingId), undefined],
      ["DELETE", DEPLOY.binding(bindingId), undefined],
      ["GET", DEPLOY.preflight(bindingId), undefined],
      ["POST", DEPLOY.release(bindingId), undefined],
      ["POST", DEPLOY.rollback(bindingId), undefined],
      ["GET", DEPLOY.releases, undefined],
      ["GET", DEPLOY.detail(id), undefined],
      ["GET", DEPLOY.log(id), undefined],
    ];
    const headers = {
      "x-forwarded-for": "127.0.0.1",
      "x-nexus-token": "legacy-hook-token",
      "x-nexus-timestamp": "1761500000",
      "x-nexus-signature": "deadbeef",
    };
    const before = [await bindingCount(db()), await releaseCount(db())];
    const callsBefore = stage.fake.state.calls.length + stage.base.calls.length;
    for (const [method, path, body] of routes) {
      const reply = await call(stage.app.app, path, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      });
      expect(reply.status, `${method} ${path}`).toBe(401);
      expect(reply.error?.code, `${method} ${path}`).toBe("auth_required");
    }
    expect([await bindingCount(db()), await releaseCount(db())]).toEqual(before);
    expect(stage.fake.state.calls.length + stage.base.calls.length).toBe(callsBefore);
  }, 30_000);
});

describe("看不见回 404、看得见就能发（规格 RL-05、RL-08、RL-27、RL-34）", () => {
  it("甲的工程和管理员登记的一台：丙看不见——user 的五条按编号的路由逐条 404，回应去掉请求号后与访问不存在的编号逐字一样；admin 的四条丙是 403（访问闸拦在前面）；两个清单里也没有", async () => {
    const { carol, chief } = stage;
    const { serverId, bindingId } = await ready(stage, "hidden");
    const id = releaseIdOf(await stage.alice.release(bindingId));
    await stage.settled();
    const nowhere = randomUUID();
    const routes: Array<[string, string]> = [
      ["GET", DEPLOY.preflight(bindingId)],
      ["POST", DEPLOY.release(bindingId)],
      ["POST", DEPLOY.rollback(bindingId)],
      ["GET", DEPLOY.detail(id)],
      ["GET", DEPLOY.log(id)],
    ];
    for (const [method, path] of routes) {
      const hidden = await carol.request(path, { method });
      const missing = await carol.request(
        path.replaceAll(bindingId, nowhere).replaceAll(id, nowhere),
        { method },
      );
      expect(hidden.status, `${method} ${path}`).toBe(404);
      expect(hidden.error?.code, `${method} ${path}`).toBe("not_found");
      expect(stripped(hidden), `${method} ${path} 的回应`).toBe(stripped(missing));
    }
    // 改开关、停用、恢复、移除是 admin 的：非管理员在访问闸就被拦下（403），轮不到判看不看得见。
    for (const [method, path] of [
      ["PATCH", DEPLOY.binding(bindingId)],
      ["POST", DEPLOY.disable(bindingId)],
      ["POST", DEPLOY.enable(bindingId)],
      ["DELETE", DEPLOY.binding(bindingId)],
    ] as const) {
      const reply = await carol.request(path, {
        method,
        ...(method === "PATCH" ? { body: { autoRelease: true } } : {}),
      });
      expect(reply.status, `${method} ${path}`).toBe(403);
      expect(reply.error?.code, `${method} ${path}`).toBe("auth_forbidden");
    }
    // 这台服务器没被认领、丙看得见，工程看不见：那一行也不出现（两样都看得见才出现）；发布的记录同理。
    const list = (await carol.listBindings(`?serverId=${serverId}`)).body as {
      bindings: Array<{ id: string }>;
    };
    expect(list.bindings.map((row) => row.id)).not.toContain(bindingId);
    const releases = (await carol.releases()).body as { releases: Array<{ id: string }> };
    expect(releases.releases.map((row) => row.id)).not.toContain(id);
    // 管理员看得见一切：读一条不是 404，改开关是 200。
    expect((await chief.request(DEPLOY.detail(id))).status).toBe(200);
    expect((await chief.autoRelease(bindingId, true)).status).toBe(200);
  }, 30_000);

  it("同一台服务器上绑了甲看得见的和看不见的两个工程：甲的清单按这台过滤只有自己那一行（规格 RL-27）", async () => {
    const { alice, bob, chief } = stage;
    const mine = await ready(stage, "see-mine");
    const theirs = await bob.newProject(fresh("see-theirs-proj"));
    await stage.pushFiles(theirs, { "nexus.deploy.json": declaration() });
    await chief.bind(theirs, mine.serverId);
    const rows = (await alice.listBindings(`?serverId=${mine.serverId}`)).body as {
      bindings: Array<{ id: string }>;
    };
    expect(rows.bindings.map((row) => row.id)).toEqual([mine.bindingId]);
    const all = (await alice.listBindings()).body as {
      bindings: Array<{ id: string; projectId: string }>;
    };
    expect(all.bindings.some((row) => row.projectId === theirs)).toBe(false);
  }, 30_000);

  it("乙看得见自己的工程、也看得见这台（没被认领的）就能发，不看是谁绑的；登记、绑定、停用、改开关只有管理员能做（规格 RL-34）", async () => {
    const { bob, chief } = stage;
    const projectId = await bob.newProject(fresh("see-bob-proj"));
    await stage.pushFiles(projectId, { "nexus.deploy.json": declaration() });
    const serverId = await chief.server(fresh("see-bob-srv"), { connection: ownHost("see-bob") });
    const bindingId = bindingIdOf(await chief.bind(projectId, serverId));
    expect((await bob.release(bindingId)).status).toBe(202);
    await stage.settled();

    const forbidden: Array<[string, Record<string, unknown>]> = [
      ["/api/v1/servers", { method: "POST", body: { name: fresh("nope") } }],
      [DEPLOY.bindings, { method: "POST", body: { projectId, serverId } }],
      [DEPLOY.binding(bindingId), { method: "PATCH", body: { autoRelease: true } }],
      [DEPLOY.disable(bindingId), { method: "POST" }],
      [DEPLOY.enable(bindingId), { method: "POST" }],
      [DEPLOY.binding(bindingId), { method: "DELETE" }],
    ];
    for (const [path, options] of forbidden) {
      const reply = await bob.request(path, options);
      expect(reply.status, `${String(options.method)} ${path}`).toBe(403);
      expect(reply.error?.code, path).toBe("auth_forbidden");
    }
    expect(await bindingRow(db(), bindingId)).toMatchObject({ enabled: true, auto_release: false });
  }, 30_000);

  it("看不看得见只问两个模块的公开判定（规格 RL-08）：这台被别的组认领了，再把服务器那边的判定换成「谁也看不见」：非管理员的读路由全是 404、清单是空的", async () => {
    const group = await seedGroup(db(), { name: fresh("blind-team") });
    const blind = await stageDeploy(db(), {
      servers: { canSee: () => ({ kind: "claimed", groupIds: [] }) },
      dataDir: join(stage.dataDir, "blind"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const { serverId, bindingId } = await ready(blind, "blind");
      // 判定桩只管被认领的服务器（没被认领的人人看得见，是规格的规矩）：先让一个组认领它。
      const claim = await blind.chief.request(`/api/v1/groups/${group.id}/servers`, {
        method: "PUT",
        body: { serverIds: [serverId] },
      });
      expect(claim.status).toBe(200);
      expect(await blind.alice.listBindings(`?serverId=${serverId}`)).toMatchObject({
        status: 200,
        body: { bindings: [] },
      });
      expect((await blind.alice.preflight(bindingId)).status).toBe(404);
      expect((await blind.alice.release(bindingId)).status).toBe(404);
    } finally {
      await blind.stop();
    }
  }, 30_000);
});

afterAll(async () => {
  await stage.close();
  await database.close();
});
