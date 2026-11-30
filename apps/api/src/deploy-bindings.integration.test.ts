import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  APP_ROOT,
  declaration,
  DEPLOY,
  type DeployStage,
  stageDeploy,
} from "./testing/deploy-stage.ts";
import { bindingCount, bindingIdOf, bindingRow, deployEvents } from "./testing/deploy-tables.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 绑定建成、移除、停用与恢复、自动发布开关（规格 RL-22 到 RL-25、RL-57）：进程内的库加真路由，
 * deploy_bindings 真跑过。建、停用、恢复、改开关都不连那台机器：全程看假执行器的调用数。
 */

const BINDING_KEYS = [
  "ahead",
  "autoRelease",
  "createdAt",
  "deployedAt",
  "deployedCommit",
  "deployedVersion",
  "enabled",
  "health",
  "healthCheckedAt",
  "id",
  "lastHealthyAt",
  "lastReleaseId",
  "projectId",
  "runningVersion",
  "serverId",
  "updatedAt",
];

let database: DatabaseHandle;
let stage: DeployStage;
const db = () => database.db;
/** 每条用例一个没用过的名字。 */
let serial = 0;
const fresh = (prefix: string): string => `${prefix}-${String((serial += 1))}`;

/**
 * 一个带声明的工程、登记一台，回两者。工程缺省由管理员建；要给普通账号看得见，就让他自己建
 * （规格 G-32：非管理员只看得见自己建的、或所在组认领的工程；服务器没被认领的人人看得见）。
 */
async function fixture(
  prefix: string,
  owner: "chief" | "alice" | "bob" = "chief",
): Promise<{ projectId: string; serverId: string }> {
  const projectId = await stage[owner].newProject(fresh(`${prefix}-proj`));
  await stage.pushFiles(projectId, { "nexus.deploy.json": declaration() });
  const serverId = await stage.chief.server(fresh(`${prefix}-srv`));
  return { projectId, serverId };
}

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("绑定（规格 RL-22）", () => {
  it("管理员把工程绑到服务器：201，Binding 恰好十六键、逐字段对上；读表逐字段对上；没发成过算待发布；假执行器没有多收命令；一条 created 事件", async () => {
    const { chief } = stage;
    const { projectId, serverId } = await fixture("bind");
    const callsBefore = stage.base.calls.length + stage.fake.state.calls.length;
    const reply = await chief.bind(projectId, serverId, "req-bind-1");
    expect(reply.status).toBe(201);
    const binding = (reply.body as { binding: Record<string, unknown> }).binding;
    expect(Object.keys(binding).sort()).toEqual(BINDING_KEYS);
    const at = stage.clock.now().toISOString();
    expect(binding).toEqual({
      id: expect.any(String),
      projectId,
      serverId,
      enabled: true,
      autoRelease: false,
      deployedCommit: "",
      deployedVersion: "",
      deployedAt: "",
      ahead: true,
      health: "not_deployed",
      healthCheckedAt: "",
      lastHealthyAt: "",
      runningVersion: "",
      lastReleaseId: "",
      createdAt: at,
      updatedAt: at,
    });
    const row = await bindingRow(db(), binding.id as string);
    expect(row).toMatchObject({
      id: binding.id,
      project_id: projectId,
      server_id: serverId,
      enabled: true,
      auto_release: false,
      deployed_commit: "",
      deployed_at: null,
      ahead: true,
      health: "not_deployed",
      health_checked_at: null,
      last_healthy_at: null,
      running_version: "",
      deployed_version: "",
      last_release_id: null,
      unhealthy_rounds: 0,
      auto_commit: "",
      auto_blocked_commit: "",
      unit_digest: "",
      deployed_declaration: null,
    });
    expect(row?.created_at).toEqual(row?.updated_at);
    // 建绑定只读了一次裸仓（算待发布），没有连那台机器。
    expect(stage.base.calls.length + stage.fake.state.calls.length).toBe(callsBefore);
    const events = await deployEvents(db(), "deploy.binding.created", binding.id as string);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: "deploy",
      subject: binding.id,
      payload: { bindingId: binding.id, projectId, serverId, actorId: chief.id },
      trace_id: "req-bind-1",
    });
  }, 30_000);

  it("再绑一次：200、编号相同，绑定数不多、事件不多；清单按工程、按服务器过滤各是那一行", async () => {
    const { chief, alice } = stage;
    const { projectId, serverId } = await fixture("twice", "alice");
    const first = bindingIdOf(await chief.bind(projectId, serverId));
    const countBefore = await bindingCount(db());
    const eventsBefore = (await deployEvents(db())).length;
    const again = await chief.bind(projectId, serverId);
    expect(again.status).toBe(200);
    expect(bindingIdOf(again)).toBe(first);
    expect(await bindingCount(db())).toBe(countBefore);
    expect((await deployEvents(db())).length).toBe(eventsBefore);

    // 甲自己建的工程、没被认领的服务器：甲的清单里按工程、按服务器各过滤出这一行。
    const byProject = await alice.listBindings(`?projectId=${projectId}`);
    expect(byProject.status).toBe(200);
    expect(
      (byProject.body as { bindings: Array<{ id: string }> }).bindings.map((row) => row.id),
    ).toEqual([first]);
    const byServer = await alice.listBindings(`?serverId=${serverId}`);
    expect(
      (byServer.body as { bindings: Array<{ id: string }> }).bindings.map((row) => row.id),
    ).toEqual([first]);
    const both = await alice.listBindings(`?projectId=${projectId}&serverId=${serverId}`);
    expect((both.body as { bindings: unknown[] }).bindings).toHaveLength(1);
  }, 30_000);

  it("工程或服务器不存在：400 invalid_request，绑定数不变、事件不发；普通账号绑：403", async () => {
    const { chief, alice } = stage;
    const { projectId, serverId } = await fixture("missing");
    const countBefore = await bindingCount(db());
    const eventsBefore = (await deployEvents(db())).length;
    const bad = [
      await chief.bind(randomUUID(), serverId),
      await chief.bind(projectId, randomUUID()),
    ];
    for (const reply of bad) {
      expect(reply.status).toBe(400);
      expect(reply.error?.code).toBe("invalid_request");
    }
    const forbidden = await alice.bind(projectId, serverId);
    expect(forbidden.status).toBe(403);
    expect(forbidden.error?.code).toBe("auth_forbidden");
    expect(await bindingCount(db())).toBe(countBefore);
    expect((await deployEvents(db())).length).toBe(eventsBefore);
  }, 30_000);
});

describe("停用与恢复（规格 RL-24）", () => {
  it("停用：enabled 假、health 是 disabled，一条 updated（enabled 从真到假，cause 是 admin，带 actorId 和请求号）；发起 409 deploy_binding_disabled，假执行器没有多收命令", async () => {
    const { chief, bob } = stage;
    // 工程由乙自己建：他看得见自己的工程和这台没被认领的服务器，所以能对它发起（规格 RL-34）。
    const { projectId, serverId } = await fixture("disable", "bob");
    const id = bindingIdOf(await chief.bind(projectId, serverId));
    const callsBefore = stage.base.calls.length + stage.fake.state.calls.length;

    const disabled = await chief.disable(id);
    expect(disabled.status).toBe(200);
    expect((disabled.body as { binding: Record<string, unknown> }).binding).toMatchObject({
      id,
      enabled: false,
      health: "disabled",
    });
    const row = await bindingRow(db(), id);
    expect(row).toMatchObject({ enabled: false, health: "disabled", unhealthy_rounds: 0 });
    const updated = await deployEvents(db(), "deploy.binding.updated", id);
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      source: "deploy",
      subject: id,
      payload: {
        bindingId: id,
        projectId,
        serverId,
        actorId: chief.id,
        changes: { enabled: { from: true, to: false } },
        cause: "admin",
      },
      trace_id: disabled.requestId,
    });

    // 看得见的人发起：409 deploy_binding_disabled；什么都没连。
    const refused = await bob.release(id);
    expect(refused.status).toBe(409);
    expect(refused.error?.code).toBe("deploy_binding_disabled");
    const rollback = await bob.rollback(id);
    expect(rollback.status).toBe(409);
    expect(rollback.error?.code).toBe("deploy_binding_disabled");
    expect(stage.base.calls.length + stage.fake.state.calls.length).toBe(callsBefore);
  }, 30_000);

  it("恢复：enabled 真，一条 updated；再停用一次（已经是停用）回 200、不发事件、更新时间不动；停用、恢复、建、移除、改开关普通账号都是 403", async () => {
    const { chief, alice } = stage;
    const { projectId, serverId } = await fixture("enable");
    const id = bindingIdOf(await chief.bind(projectId, serverId));
    expect((await chief.disable(id)).status).toBe(200);
    const eventsBefore = (await deployEvents(db(), "deploy.binding.updated", id)).length;

    const enabled = await chief.enable(id);
    expect(enabled.status).toBe(200);
    expect((enabled.body as { binding: Record<string, unknown> }).binding).toMatchObject({
      id,
      enabled: true,
    });
    // 恢复把健康置回待探测（审查 D-05，2026-12-01：原先只翻标志，到下一轮探测之前那一行还写着「已停用」）。
    // 这条没发成过、探不到：回到 not_deployed，不停在待探测（发成过的那条是 unknown，见下面一条用例）。
    expect((await bindingRow(db(), id))?.health).toBe("not_deployed");
    expect(await deployEvents(db(), "deploy.binding.updated", id)).toHaveLength(eventsBefore + 1);

    const again = await chief.disable(id);
    expect(again.status).toBe(200);
    expect(await deployEvents(db(), "deploy.binding.updated", id)).toHaveLength(eventsBefore + 2);
    // 已经停用的再停用：值没变，不发事件、更新时间不动。
    const settled = await bindingRow(db(), id);
    const onceMore = await chief.disable(id);
    expect(onceMore.status).toBe(200);
    expect(await deployEvents(db(), "deploy.binding.updated", id)).toHaveLength(eventsBefore + 2);
    expect((await bindingRow(db(), id))?.updated_at).toBe(settled?.updated_at);

    const forbidden: Array<Promise<unknown>> = [
      alice.disable(randomUUID()),
      alice.enable(randomUUID()),
      alice.autoRelease(id, true),
      alice.remove(id),
    ];
    for (const reply of await Promise.all(forbidden)) {
      expect((reply as { status: number }).status).toBe(403);
      expect((reply as { error?: { code: string } }).error?.code).toBe("auth_forbidden");
    }
  }, 30_000);
});

describe("自动发布开关（规格 RL-25）", () => {
  it("改成真：200、autoRelease 真，事件一条带 actorId 和请求号（changes 只有 autoRelease）；再改成真：200、事件数不变、更新时间不动；改成假：又一条", async () => {
    const { chief } = stage;
    const { projectId, serverId } = await fixture("auto");
    const id = bindingIdOf(await chief.bind(projectId, serverId));
    const on = await chief.autoRelease(id, true, "req-auto-on");
    expect(on.status).toBe(200);
    expect((on.body as { binding: { autoRelease: boolean } }).binding.autoRelease).toBe(true);
    expect((await bindingRow(db(), id))?.auto_release).toBe(true);
    const events = await deployEvents(db(), "deploy.binding.updated", id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      payload: {
        actorId: chief.id,
        changes: { autoRelease: { from: false, to: true } },
        cause: "admin",
      },
      trace_id: "req-auto-on",
    });

    const before = await bindingRow(db(), id);
    const same = await chief.autoRelease(id, true);
    expect(same.status).toBe(200);
    expect(await deployEvents(db(), "deploy.binding.updated", id)).toHaveLength(1);
    expect((await bindingRow(db(), id))?.updated_at).toBe(before?.updated_at);

    expect((await chief.autoRelease(id, false)).status).toBe(200);
    expect(await deployEvents(db(), "deploy.binding.updated", id)).toHaveLength(2);
  }, 30_000);

  it("autoRelease 不是布尔、多带键、编号不是 UUID：400；库不变", async () => {
    const { chief } = stage;
    const { projectId, serverId } = await fixture("shape");
    const id = bindingIdOf(await chief.bind(projectId, serverId));
    const before = await bindingRow(db(), id);
    const eventsBefore = (await deployEvents(db())).length;
    for (const body of [
      { autoRelease: "true" },
      { autoRelease: 1 },
      { autoRelease: true, enabled: false },
      {},
    ]) {
      const reply = await chief.request(DEPLOY.binding(id), { method: "PATCH", body });
      expect(reply.status, JSON.stringify(body)).toBe(400);
      expect(reply.error?.code).toBe("invalid_request");
    }
    const bad = await chief.request(DEPLOY.binding("not-a-uuid"), {
      method: "PATCH",
      body: { autoRelease: true },
    });
    expect(bad.status).toBe(400);
    expect(await bindingRow(db(), id)).toEqual(before);
    expect((await deployEvents(db())).length).toBe(eventsBefore);
  }, 30_000);
});

describe("移除（规格 RL-23）", () => {
  it("移除：200，绑定数减一，一条 deleted 事件；线上不动（假执行器没有多收命令）；再移除：404；看不清服务器的那台不配档案也绑得上", async () => {
    const { chief, alice } = stage;
    const { projectId, serverId } = await fixture("remove");
    const id = bindingIdOf(await chief.bind(projectId, serverId));
    const countBefore = await bindingCount(db());
    const callsBefore = stage.base.calls.length + stage.fake.state.calls.length;
    const removed = await chief.remove(id);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true });
    expect(await bindingCount(db())).toBe(countBefore - 1);
    expect(await bindingRow(db(), id)).toBeUndefined();
    expect(stage.base.calls.length + stage.fake.state.calls.length).toBe(callsBefore);
    const events = await deployEvents(db(), "deploy.binding.deleted", id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      payload: { bindingId: id, projectId, serverId, actorId: chief.id },
    });
    expect((await chief.remove(id)).status).toBe(404);
    // 乙看得见工程和服务器：移除不归他（403）；按编号预检是 404（已经不在）。
    expect((await alice.remove(id)).status).toBe(403);
    expect((await alice.preflight(id)).status).toBe(404);
  }, 30_000);

  it("应用根目录留空的服务器也绑得上（远端路径到发布时才要它）；清单里没有任何值是档案里的用户名或主机名，也不含应用根目录", async () => {
    const { chief, alice } = stage;
    const projectId = await stage.alice.newProject(fresh("bare-proj"));
    const serverId = await stage.chief.server(fresh("bare-srv"), { appRoot: "" });
    const id = bindingIdOf(await chief.bind(projectId, serverId));
    const list = await alice.listBindings(`?projectId=${projectId}`);
    expect(list.status).toBe(200);
    const bindings = (list.body as { bindings: Array<Record<string, unknown>> }).bindings;
    expect(bindings.map((row) => row.id)).toEqual([id]);
    // 任何键的值都不是档案里的用户名或主机名，也不含应用根目录（规格 RL-06）。
    const text = JSON.stringify(list.body);
    expect(text).not.toContain("10.0.0.1");
    expect(text).not.toContain(APP_ROOT.slice(1));
    for (const binding of bindings) {
      for (const [key, value] of Object.entries(binding)) {
        expect(value, key).not.toBe("deploy");
        expect(value, key).not.toBe("10.0.0.1");
      }
    }
  }, 30_000);
});
