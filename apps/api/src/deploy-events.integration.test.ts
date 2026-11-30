import type { DeployRepo } from "@nexus/deploy";
import type { DatabaseHandle, Db } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEPLOY, declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import {
  bindingCount,
  bindingIdOf,
  bindingRow,
  deployEvents,
  releaseCount,
  releaseIdOf,
  throwingDeployRepo,
} from "./testing/deploy-tables.ts";
import { BUILD, fresh, ownHost, ready } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 事件（规格 RL-60 到 RL-63）：类型、source、subject、payload 的键集合与规格的表一致，请求号跟请求走；
 * 内容里不出连接档案、应用根目录、报错原文；写库和发事件在同一个事务里（仓储在写入之后故意抛错，两头都不落）。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;
/** 不该出现在事件和回应里的几串（连接档案、应用根目录、编排的标准错误原文）。 */
const SECRETS = ["zq-user", "zq-host.secret.internal", "/srv/zq-secret-apps", "zq-stderr-secret"];
const PROFILE = { user: "zq-user", host: "zq-host.secret.internal", port: 29601 };
const STDERR = "zq-stderr-secret /srv/zq-secret-apps/x";

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

const keysOf = (payload: Record<string, unknown>): string[] => Object.keys(payload).sort();

describe("绑定的三件事（规格 RL-60）", () => {
  it("建、改开关、停用、恢复、移除：各一条，source、subject、payload 的键集合、changes、cause 如表；traceId 是请求号、actorId 是管理员", async () => {
    const { alice, chief } = stage;
    const projectId = await alice.newProject(fresh("ev-bind-proj"));
    const serverId = await chief.server(fresh("ev-bind-srv"), { connection: ownHost("ev-bind") });
    const bindingId = bindingIdOf(await chief.bind(projectId, serverId, "req-ev-bind"));
    const byId = (type: string) => deployEvents(db(), type, bindingId);
    expect(await byId("deploy.binding.created")).toEqual([
      {
        type: "deploy.binding.created",
        source: "deploy",
        subject: bindingId,
        payload: { bindingId, projectId, serverId, actorId: chief.id },
        trace_id: "req-ev-bind",
      },
    ]);

    expect((await chief.autoRelease(bindingId, true, "req-ev-auto")).status).toBe(200);
    expect(
      (await chief.request(DEPLOY.disable(bindingId), { method: "POST", requestId: "req-ev-off" }))
        .status,
    ).toBe(200);
    expect(
      (await chief.request(DEPLOY.enable(bindingId), { method: "POST", requestId: "req-ev-on" }))
        .status,
    ).toBe(200);
    const updated = await byId("deploy.binding.updated");
    expect(
      updated.map((event) => [event.trace_id, event.payload.changes, event.payload.cause]),
    ).toEqual([
      ["req-ev-auto", { autoRelease: { from: false, to: true } }, "admin"],
      ["req-ev-off", { enabled: { from: true, to: false } }, "admin"],
      ["req-ev-on", { enabled: { from: false, to: true } }, "admin"],
    ]);
    for (const event of updated) {
      expect(keysOf(event.payload), event.type).toEqual([
        "actorId",
        "bindingId",
        "cause",
        "changes",
        "projectId",
        "serverId",
      ]);
      expect(event.subject).toBe(bindingId);
      expect(event.source).toBe("deploy");
    }

    expect(
      (
        await chief.request(DEPLOY.binding(bindingId), {
          method: "DELETE",
          requestId: "req-ev-del",
        })
      ).status,
    ).toBe(200);
    expect(await byId("deploy.binding.deleted")).toEqual([
      {
        type: "deploy.binding.deleted",
        source: "deploy",
        subject: bindingId,
        payload: { bindingId, projectId, serverId, actorId: chief.id },
        trace_id: "req-ev-del",
      },
    ]);
  }, 30_000);
});

describe("发布的事件（规格 RL-60）与内容（规格 RL-61）", () => {
  it("人发的成功一条、失败一条：started、succeeded、failed 的键集合与表一致；started 的请求号是发起那一次的；后两条是后台发的，没有请求号", async () => {
    const { alice } = stage;
    const { projectId, serverId, bindingId, head } = await ready(stage, "ev-ok");
    const reply = await alice.release(bindingId, "req-ev-release");
    const id = releaseIdOf(reply);
    await stage.settled();
    expect(await deployEvents(db(), "deploy.release.started", id)).toEqual([
      {
        type: "deploy.release.started",
        source: "deploy",
        subject: id,
        payload: {
          releaseId: id,
          projectId,
          serverId,
          bindingId,
          commit: head,
          trigger: "person",
          actorId: alice.id,
        },
        trace_id: "req-ev-release",
      },
    ]);
    const succeeded = await deployEvents(db(), "deploy.release.succeeded", id);
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0]).toMatchObject({ source: "deploy", subject: id, trace_id: null });
    expect(keysOf(succeeded[0]?.payload ?? {})).toEqual([
      "actorId",
      "commit",
      "durationMs",
      "projectId",
      "releaseId",
      "serverId",
      "trigger",
    ]);
    expect(typeof succeeded[0]?.payload.durationMs).toBe("number");

    const bad = await ready(stage, "ev-fail", declaration({ build: BUILD }));
    stage.fake.script.push({
      host: bad.host.host,
      step: "step",
      commandIncludes: BUILD,
      outcome: "fail",
      stderr: STDERR,
    });
    try {
      const failedId = releaseIdOf(await alice.release(bad.bindingId, "req-ev-fail"));
      await stage.settled();
      const failed = await deployEvents(db(), "deploy.release.failed", failedId);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        source: "deploy",
        subject: failedId,
        trace_id: null,
        payload: { step: "build", switchedBack: false, trigger: "person", actorId: alice.id },
      });
      expect(keysOf(failed[0]?.payload ?? {})).toEqual([
        "actorId",
        "commit",
        "projectId",
        "releaseId",
        "serverId",
        "step",
        "switchedBack",
        "trigger",
      ]);
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);

  it("连接档案、应用根目录、报错原文：发布模块十条路由的回应和它发的全部事件里，一个串都不出现", async () => {
    const { alice, chief } = stage;
    const projectId = await alice.newProject(fresh("ev-leak-proj"));
    const serverId = await chief.server(fresh("ev-leak-srv"), {
      connection: PROFILE,
      appRoot: "/srv/zq-secret-apps",
    });
    const bindingId = bindingIdOf(await chief.bind(projectId, serverId, "req-ev-leak"));
    await stage.pushFiles(projectId, { "nexus.deploy.json": declaration({ build: BUILD }) });
    const replies: Array<unknown> = [await alice.listBindings(), await alice.preflight(bindingId)];
    stage.fake.script.push({
      host: PROFILE.host,
      step: "step",
      commandIncludes: BUILD,
      outcome: "fail",
      stderr: STDERR,
    });
    try {
      replies.push(await alice.release(bindingId, "req-ev-leak-release"));
      await stage.settled();
    } finally {
      stage.fake.script.pop();
    }
    const list = await alice.releases(`?projectId=${projectId}`);
    const id = (list.body as { releases: Array<{ id: string }> }).releases[0]?.id ?? "";
    replies.push(list, await alice.detail(id), await alice.log(id));
    for (const reply of replies) {
      for (const secret of SECRETS) expect(JSON.stringify(reply), secret).not.toContain(secret);
    }
    for (const event of await deployEvents(db())) {
      for (const secret of SECRETS)
        expect(JSON.stringify(event), `${event.type} ${secret}`).not.toContain(secret);
    }
  }, 30_000);
});

/** 装一个仓储在某个方法写入之后故意抛错的应用（规格 RL-62）。 */
async function throwing(after: keyof DeployRepo): Promise<DeployStage> {
  return stageDeploy(db(), {
    repo: throwingDeployRepo(after),
    dataDir: join(stage.dataDir, `throw-${after}`),
    projectsRoot: stage.projectsRoot,
  });
}

describe("写库和发事件在同一个事务里（规格 RL-62）", () => {
  it("建绑定：仓储写入之后抛错，回 500，绑定数不变、没有新的 created 事件", async () => {
    const { alice } = stage;
    const local = await throwing("insertBinding");
    try {
      const projectId = await alice.newProject(fresh("ev-tx-bind-proj"));
      const serverId = await local.chief.server(fresh("ev-tx-bind-srv"), {
        connection: ownHost("ev-tx-bind"),
      });
      const before = await bindingCount(db());
      const eventsBefore = (await deployEvents(db(), "deploy.binding.created")).length;
      const reply = await local.chief.bind(projectId, serverId, "req-ev-tx-bind");
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect(await bindingCount(db())).toBe(before);
      expect(await deployEvents(db(), "deploy.binding.created")).toHaveLength(eventsBefore);
    } finally {
      await local.stop();
    }
  }, 30_000);

  it("发健康：探测一轮不健康之后仓储抛错，健康和计数都不动、没有事件；第二轮也不动（不翻转就不发）", async () => {
    const current = await ready(stage, "ev-tx-health");
    releaseIdOf(await stage.alice.release(current.bindingId));
    await stage.settled();
    const local = await throwing("recordHealth");
    try {
      local.fake.host(current.host).healthStatus = 500;
      const before = await bindingRow(db(), current.bindingId);
      await local.advance(60_000);
      await local.advance(60_000);
      expect(await bindingRow(db(), current.bindingId)).toMatchObject({
        health: "healthy",
        unhealthy_rounds: 0,
        health_checked_at: before?.health_checked_at,
      });
      expect(await deployEvents(db(), "deploy.binding.down", current.bindingId)).toHaveLength(0);
    } finally {
      await local.stop();
    }
  }, 30_000);

  it("发起：发布记录写入之后抛错，回 500，记录不多、没有新的 started 事件", async () => {
    const local = await throwing("insertRunning");
    try {
      const { bindingId } = await ready(local, "ev-tx-start");
      const before = await releaseCount(db());
      const eventsBefore = (await deployEvents(db(), "deploy.release.started")).length;
      const reply = await local.alice.release(bindingId, "req-ev-tx-start");
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect(await releaseCount(db())).toBe(before);
      expect(await deployEvents(db(), "deploy.release.started")).toHaveLength(eventsBefore);
    } finally {
      await local.stop();
    }
  }, 30_000);
});
