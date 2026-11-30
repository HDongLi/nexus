import type { DatabaseHandle, Db } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declaration, DEPLOY, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import {
  bindingIdOf,
  bindingRow,
  deployEvents,
  releaseCount,
  releaseIdOf,
  releaseRow,
} from "./testing/deploy-tables.ts";
import { fresh, mark, ownHost, ready, since } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 一键回退与回退之后（规格 RL-55、RL-56，并入 RL-26「回退到旧提交时按旧提交的说明跑」）：
 * 要发的提交是这台服务器上上一次发成的那个；七步照走；成功了顺手关掉这条绑定的自动发布。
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

/** 发过两版（甲、乙，启动命令不同）的绑定：线上是乙。 */
async function twoVersions(prefix: string): Promise<{
  projectId: string;
  serverId: string;
  bindingId: string;
  a: string;
  b: string;
}> {
  const projectId = await stage.alice.newProject(fresh(`${prefix}-proj`));
  const a = await stage.pushFiles(projectId, {
    "nexus.deploy.json": declaration({ start: "node dist/old.js" }),
    "README.md": "# 甲\n",
  });
  const serverId = await stage.chief.server(fresh(`${prefix}-srv`), {
    connection: ownHost(prefix),
  });
  const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
  releaseIdOf(await stage.alice.release(bindingId));
  await stage.settled();
  const b = await stage.pushFiles(projectId, {
    "nexus.deploy.json": declaration({ start: "node dist/new.js" }),
  });
  releaseIdOf(await stage.alice.release(bindingId));
  await stage.settled();
  return { projectId, serverId, bindingId, a, b };
}

describe("一键回退（规格 RL-55、RL-26）", () => {
  it("发过甲、乙之后点回退：202，commit 是甲、触发是 rollback；七步照走、发成；服务单元按甲的声明重写（旧提交的启动命令）", async () => {
    const { alice } = stage;
    const { projectId, serverId, bindingId, a, b } = await twoVersions("rollback");
    const at = mark(stage);
    const reply = await alice.request(DEPLOY.rollback(bindingId), {
      method: "POST",
      requestId: "req-rollback-1",
    });
    expect(reply.status).toBe(202);
    const release = (reply.body as { release: Record<string, unknown> }).release;
    expect(release).toMatchObject({
      projectId,
      serverId,
      bindingId,
      commit: a,
      trigger: "rollback",
      status: "running",
      createdById: alice.id,
    });
    const id = release.id as string;
    await stage.settled();

    const row = await releaseRow(db(), id);
    expect(row).toMatchObject({ status: "succeeded", commit: a, trigger: "rollback" });
    expect(row?.steps.map((step) => step.status)).toEqual([
      "passed",
      "skipped",
      "skipped",
      "passed",
      "passed",
      "passed",
      "passed",
    ]);
    // 服务单元按甲的声明生成：启动命令是旧提交的那一个；健康检查问的也是甲的声明。
    const units = since(stage, at).filter((call) => call.script === "unit");
    expect(units).toHaveLength(1);
    expect(units[0]?.args[1]).toContain("ExecStart=node dist/old.js");
    expect(units[0]?.args[1]).not.toContain("new.js");
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      deployed_commit: a,
      health: "healthy",
      deployed_declaration: { start: "node dist/old.js" },
    });

    const started = await deployEvents(db(), "deploy.release.started", id);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      source: "deploy",
      subject: id,
      payload: {
        releaseId: id,
        projectId,
        serverId,
        bindingId,
        commit: a,
        trigger: "rollback",
        actorId: alice.id,
      },
      trace_id: "req-rollback-1",
    });
    const succeeded = await deployEvents(db(), "deploy.release.succeeded", id);
    expect(succeeded[0]?.payload).toMatchObject({
      commit: a,
      trigger: "rollback",
      actorId: alice.id,
    });

    // 再点一次：上一次发成的、不是当前这个，是乙——回到乙。
    const again = releaseIdOf(await alice.rollback(bindingId));
    await stage.settled();
    expect(await releaseRow(db(), again)).toMatchObject({ status: "succeeded", commit: b });
    expect((await bindingRow(db(), bindingId))?.deployed_commit).toBe(b);
  }, 60_000);

  it("没发过、只发过一次：409 deploy_nothing_to_rollback，记录不多；看不见这个工程的人问是 404（规格 RL-05）", async () => {
    const { alice, bob } = stage;
    const never = await ready(stage, "nothing");
    const before = await releaseCount(db());
    const refused = await alice.rollback(never.bindingId);
    expect(refused.status).toBe(409);
    expect(refused.error?.code).toBe("deploy_nothing_to_rollback");
    expect(await releaseCount(db())).toBe(before);

    releaseIdOf(await alice.release(never.bindingId));
    await stage.settled();
    expect((await alice.rollback(never.bindingId)).status).toBe(409);
    expect(await releaseCount(db())).toBe(before + 1);
    expect((await bob.rollback(never.bindingId)).status).toBe(404);
  }, 30_000);
});

describe("回退之后（规格 RL-56）", () => {
  it("开着自动发布时回退成功：自动发布关了，一条 updated（changes 只有 autoRelease、cause 是 rollback、带点回退的人）；拨十分钟没有新的发布", async () => {
    const { alice, chief } = stage;
    const { projectId, serverId, bindingId } = await twoVersions("auto-off");
    expect((await chief.autoRelease(bindingId, true)).status).toBe(200);
    const updatedBefore = (await deployEvents(db(), "deploy.binding.updated", bindingId)).length;
    const before = await releaseCount(db());

    const id = releaseIdOf(await alice.rollback(bindingId));
    await stage.settled();
    expect((await releaseRow(db(), id))?.status).toBe("succeeded");
    expect(await bindingRow(db(), bindingId)).toMatchObject({ auto_release: false, ahead: true });
    const updated = await deployEvents(db(), "deploy.binding.updated", bindingId);
    expect(updated).toHaveLength(updatedBefore + 1);
    expect(updated.at(-1)?.payload).toEqual({
      bindingId,
      projectId,
      serverId,
      actorId: alice.id,
      changes: { autoRelease: { from: true, to: false } },
      cause: "rollback",
    });

    // 默认分支上更新的乙还等着，但自动发布已经关了：十轮探测里一条都不发，线上还是甲。
    for (let round = 0; round < 10; round += 1) await stage.advance(60_000);
    expect(await releaseCount(db())).toBe(before + 1);
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      auto_release: false,
      deployed_commit: (await releaseRow(db(), id))?.commit,
    });
  }, 60_000);

  it("回退前自动发布就是关的：回退成功后事件不多", async () => {
    const { alice } = stage;
    const { bindingId } = await twoVersions("auto-closed");
    const updatedBefore = (await deployEvents(db(), "deploy.binding.updated", bindingId)).length;
    const id = releaseIdOf(await alice.rollback(bindingId));
    await stage.settled();
    expect((await releaseRow(db(), id))?.status).toBe("succeeded");
    expect(await deployEvents(db(), "deploy.binding.updated", bindingId)).toHaveLength(
      updatedBefore,
    );
    expect((await bindingRow(db(), bindingId))?.auto_release).toBe(false);
  }, 60_000);
});
