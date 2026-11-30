import { SCRIPTS, unitNameOf } from "@nexus/deploy";
import type { DatabaseHandle, Db } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { bindingIdOf, bindingRow, deployEvents, releaseIdOf } from "./testing/deploy-tables.ts";
import { countingGit, fresh, ready } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 探测与待发布、健康翻转才发事件（规格 RL-28、RL-32、RL-33；读路由不探、不跑 git 是 RL-27、RL-28）。
 * 定时器是现场的假队列：拨 60 秒就是一轮。健康的七种取值在 deploy-health。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

/** 发成过一版的一条绑定：探测从它身上开始。 */
async function deployed(app: DeployStage, prefix: string) {
  const current = await ready(app, prefix);
  releaseIdOf(await app.alice.release(current.bindingId));
  await app.settled();
  return current;
}

describe("一轮探测（规格 RL-28）", () => {
  it("一台服务器上三条绑定（停用、没发过、在役）：一轮里假服务器只收到一条状态命令，只问在役的那条；在役的 healthCheckedAt 前进，另两条不动", async () => {
    const { alice, chief } = stage;
    const live = await deployed(stage, "probe-live");
    // 一个工程在一台上只有一条绑定：另两条换两个工程，绑到同一台。
    const another = async (prefix: string): Promise<string> => {
      const projectId = await alice.newProject(fresh(`${prefix}-proj`));
      await stage.pushFiles(projectId, { "nexus.deploy.json": declaration() });
      return bindingIdOf(await chief.bind(projectId, live.serverId));
    };
    const never = await another("probe-never");
    const retired = await another("probe-retired");
    releaseIdOf(await alice.release(retired));
    await stage.settled();
    expect((await chief.disable(retired)).status).toBe(200);

    const before = await Promise.all(
      [live.bindingId, never, retired].map((id) => bindingRow(db(), id)),
    );
    const at = stage.fake.state.calls.length;
    await stage.advance(60_000);
    const calls = stage.fake.state.calls.slice(at);
    expect(calls.map((call) => call.script)).toEqual(["status"]);
    expect(calls[0]?.args).toEqual([unitNameOf(live.projectId), "8080", "/api/health"]);
    const after = await Promise.all(
      [live.bindingId, never, retired].map((id) => bindingRow(db(), id)),
    );
    expect(after[0]?.health_checked_at).not.toBe(before[0]?.health_checked_at);
    expect(Date.parse(after[0]?.health_checked_at ?? "")).toBe(stage.clock.now().getTime());
    expect(after[1]).toMatchObject({ health: "not_deployed", health_checked_at: null });
    expect(after[2]).toMatchObject({
      health: "disabled",
      health_checked_at: before[2]?.health_checked_at,
    });
  }, 30_000);

  it("状态命令只问不改：systemctl 只跟 is-active、is-enabled；脚本里没有重启、停、启用、写文件", () => {
    const script = SCRIPTS.status;
    const subcommands = [...script.matchAll(/systemctl --user (\S+)/g)].map((match) => match[1]);
    expect(subcommands.length).toBeGreaterThan(0);
    for (const subcommand of subcommands) expect(["is-active", "is-enabled"]).toContain(subcommand);
    for (const mark of [
      "rm ",
      "mv ",
      "ln ",
      "systemctl --user restart",
      "daemon-reload",
      "enable ",
    ]) {
      expect(script, mark).not.toContain(mark);
    }
  });

  it("没有启用的绑定时探测不约定时器；建了一条就约；停用最后一条就清", async () => {
    // 约不约看的是整张表：这几条数得清的断言要一个自己的库（别的用例留下的绑定会让它一启动就约）。
    const own = await createTestDatabase();
    const empty = await stageDeploy(own.db, {
      dataDir: join(stage.dataDir, "unscheduled"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      expect(empty.app.deploy.service.state().scheduled).toBe(false);
      const { bindingId } = await ready(empty, "sched");
      expect(empty.app.deploy.service.state().scheduled).toBe(true);
      expect((await empty.chief.disable(bindingId)).status).toBe(200);
      expect(empty.app.deploy.service.state().scheduled).toBe(false);
    } finally {
      await empty.stop();
      await own.close();
    }
  }, 30_000);

  it("读路由不探、不跑 git：清单、发布记录清单、读一条、读日志之后，假服务器和 git 都一次没被叫到", async () => {
    const git = countingGit();
    const local = await stageDeploy(db(), {
      git: git.runner,
      dataDir: join(stage.dataDir, "reads"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      await deployed(local, "reads");
      const at = local.fake.state.calls.length;
      git.reset();
      const list = await local.alice.releases();
      expect(list.status).toBe(200);
      const releaseId = (list.body as { releases: Array<{ id: string }> }).releases[0]?.id ?? "";
      expect(releaseId).not.toBe("");
      const reads = [
        await local.alice.listBindings(),
        await local.alice.listBindings("?projectId=00000000-0000-4000-8000-000000000000"),
        await local.alice.releases("?status=succeeded"),
        await local.alice.detail(releaseId),
        await local.alice.log(releaseId),
      ];
      for (const reply of reads) expect(reply.status).toBe(200);
      // 预检不算读路由：它明着要在服务器上跑一条 true、要用 git 读最新提交（规格 RL-35），不在这里数。
      expect(local.fake.state.calls.length).toBe(at);
      expect(git.count()).toBe(0);
    } finally {
      await local.stop();
    }
  }, 30_000);
});

describe("待发布（规格 RL-32）", () => {
  it("发成后 ahead 假；给默认分支加一个提交、拨一轮：真（这一轮 git 恰一次）；再发一次成功：假；两个工程各一条启用的绑定，一轮里 git 恰两次", async () => {
    // 一轮里 git 的次数是整张表上「有启用绑定的工程数」：数得清要一个自己的库。
    const git = countingGit();
    const own = await createTestDatabase();
    const local = await stageDeploy(own.db, {
      git: git.runner,
      dataDir: join(stage.dataDir, "ahead"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const first = await deployed(local, "ahead");
      expect((await bindingRow(own.db, first.bindingId))?.ahead).toBe(false);

      await local.pushFiles(first.projectId, { "README.md": "# 新提交\n" });
      git.reset();
      await local.advance(60_000);
      expect((await bindingRow(own.db, first.bindingId))?.ahead).toBe(true);
      expect(git.count(), "每工程至多一次 git").toBe(1);

      releaseIdOf(await local.alice.release(first.bindingId));
      await local.settled();
      expect((await bindingRow(own.db, first.bindingId))?.ahead).toBe(false);

      await ready(local, "ahead-2");
      git.reset();
      await local.advance(60_000);
      expect(git.count(), "两个工程两次").toBe(2);
    } finally {
      await local.stop();
      await own.close();
    }
  }, 60_000);
});

describe("翻转才发事件（规格 RL-33）", () => {
  const downs = (id: string) => deployEvents(db(), "deploy.binding.down", id);
  const ups = (id: string) => deployEvents(db(), "deploy.binding.up", id);

  it("一轮不健康：0 条；第二轮：down 一条；第三轮健康：up 一条；一直健康：不再发；事件只带三样、没有请求号", async () => {
    const { projectId, serverId, bindingId, host } = await deployed(stage, "flip");
    const state = stage.fake.host(host);
    state.healthStatus = 500;
    await stage.advance(60_000);
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      health: "unhealthy",
      unhealthy_rounds: 1,
    });
    expect(await downs(bindingId)).toHaveLength(0);

    await stage.advance(60_000);
    expect(await bindingRow(db(), bindingId)).toMatchObject({ unhealthy_rounds: 2 });
    expect(await downs(bindingId)).toHaveLength(1);
    expect(await ups(bindingId)).toHaveLength(0);

    state.healthStatus = 200;
    await stage.advance(60_000);
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      health: "healthy",
      unhealthy_rounds: 0,
    });
    expect(Date.parse((await bindingRow(db(), bindingId))?.last_healthy_at ?? "")).toBe(
      stage.clock.now().getTime(),
    );
    expect(await ups(bindingId)).toHaveLength(1);

    await stage.advance(60_000);
    expect(await ups(bindingId)).toHaveLength(1);
    expect(await downs(bindingId)).toHaveLength(1);
    const events = [...(await downs(bindingId)), ...(await ups(bindingId))];
    for (const event of events) {
      expect(event).toMatchObject({
        source: "deploy",
        subject: bindingId,
        payload: { bindingId, projectId, serverId },
        trace_id: null,
      });
    }
  }, 60_000);

  it("一轮不健康、第二轮就健康：down、up 都不发；停用再恢复之后一轮不健康也不发，回到健康也没有 up", async () => {
    const { bindingId, host } = await deployed(stage, "flip-once");
    const state = stage.fake.host(host);
    state.healthStatus = 500;
    await stage.advance(60_000);
    state.healthStatus = 200;
    await stage.advance(60_000);
    expect(await downs(bindingId)).toHaveLength(0);
    expect(await ups(bindingId)).toHaveLength(0);

    expect((await stage.chief.disable(bindingId)).status).toBe(200);
    expect((await stage.chief.enable(bindingId)).status).toBe(200);
    // 恢复只翻标志：健康停在 disabled，等下一轮探测才有值（规格 RL-24）；连续不健康的计数在停用时清零了。
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      health: "disabled",
      unhealthy_rounds: 0,
    });
    state.healthStatus = 500;
    await stage.advance(60_000);
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      health: "unhealthy",
      unhealthy_rounds: 1,
    });
    state.healthStatus = 200;
    await stage.advance(60_000);
    expect(await downs(bindingId)).toHaveLength(0);
    expect(await ups(bindingId)).toHaveLength(0);
  }, 60_000);
});
