import { createDeployRepo, type DeployRepo } from "@nexus/deploy";
import type { DatabaseHandle, Db } from "@nexus/db";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import {
  bindingIdOf,
  bindingRow,
  deployEvents,
  logRows,
  releaseCount,
  releaseIdOf,
  releaseRow,
} from "./testing/deploy-tables.ts";
import {
  BUILD,
  mark,
  RELEASE_KEYS,
  ready,
  sawCommand,
  scriptsSince,
  STEP_ORDER,
  fresh,
  ownHost,
} from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 发起、发成、同时只跑一个、在途时的改动（规格 RL-36、RL-37、RL-39、RL-46、RL-47、RL-24、RL-57）：
 * 进程内的库加真路由，三张表真跑过；远端是仓里的假服务器。
 * 各步的失败与时限在 deploy-failures，回退在 deploy-rollback，真目录与真符号链接在 deploy-real-dirs
 * （那两条按这台机器做不做得到决定跑不跑——判的是能力，不是平台：设计 06b「端到端」末尾），翻页在 deploy-pages。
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

describe("发起与发成（规格 RL-36、RL-39、RL-46、RL-47）", () => {
  it("发起：202 是十四个键；发成后七步的结局和次序如表、远端收到的脚本次序如表；绑定上写发成的提交、健康、声明；日志行只有平台的句子", async () => {
    const { alice } = stage;
    const { projectId, serverId, bindingId, head } = await ready(stage, "ok");
    const at = mark(stage);
    const reply = await alice.release(bindingId, "req-release-1");
    expect(reply.status).toBe(202);
    const release = (reply.body as { release: Record<string, unknown> }).release;
    expect(Object.keys(release).sort()).toEqual(RELEASE_KEYS);
    expect(release).toMatchObject({
      projectId,
      serverId,
      serverName: expect.any(String),
      bindingId,
      commit: head,
      trigger: "person",
      status: "running",
      step: "fetch",
      reason: "",
      switchedBack: false,
      createdById: alice.id,
      finishedAt: "",
      startedAt: stage.clock.now().toISOString(),
    });
    await stage.settled();
    const id = release.id as string;

    const row = await releaseRow(db(), id);
    expect(row).toMatchObject({
      status: "succeeded",
      step: "cleanup",
      reason: "",
      switched_back: false,
      occupied_binding_id: null,
    });
    expect(row?.finished_at).not.toBeNull();
    expect(row?.steps.map((step) => step.name)).toEqual(STEP_ORDER);
    expect(row?.steps.map((step) => step.status)).toEqual([
      "passed",
      "skipped",
      "skipped",
      "passed",
      "passed",
      "passed",
      "passed",
    ]);
    expect(row?.steps[1]).toMatchObject({ reason: "部署声明里没有构建命令" });
    expect(row?.steps[2]).toMatchObject({ reason: "部署声明里没有迁移命令" });
    expect(
      row?.steps.every((step) => step.startedAt !== null && step.finishedAt !== null),
      "七项都有时刻",
    ).toBe(true);

    // 远端：建目录、解开、切换、写单元、重启、健康检查、收尾；没有丢弃。
    // 2026-12-04 T-0097（规格 DM-14）：取码那一步先多建一个数据根目录，所以 mkdir 多一次。
    expect(scriptsSince(stage, at)).toEqual([
      "mkdir",
      "mkdir",
      "fetch",
      "switch",
      "unit",
      "restart",
      "health",
      "prune",
    ]);
    const binding = await bindingRow(db(), bindingId);
    expect(binding).toMatchObject({
      deployed_commit: head,
      health: "healthy",
      ahead: false,
      last_release_id: id,
      deployed_declaration: { start: "node dist/main.js", port: 8080, healthPath: "/api/health" },
    });
    expect(binding?.deployed_at).not.toBeNull();
    expect(binding?.unit_digest).toHaveLength(64);

    expect((await logRows(db(), id)).map((line) => line.text)).toEqual([
      "取码开始",
      "取码结束：通过，用了 0 秒",
      "构建开始",
      "构建结束：跳过，用了 0 秒",
      "迁移开始",
      "迁移结束：跳过，用了 0 秒",
      "切换开始",
      "切换结束：通过，用了 0 秒",
      "重启开始",
      "重启结束：通过，用了 0 秒",
      "健康检查开始",
      "健康检查结束：通过，用了 0 秒",
      "健康检查第 0 秒通过",
      "发布成功，用了 0 秒",
      "收尾开始",
      "收尾结束：通过，用了 0 秒",
    ]);
    // 平台这边的中转包用完就删；默认分支没动（只读）。
    expect(await readdir(join(stage.dataDir, "deploy")).catch(() => [])).not.toContain(`${id}.tar`);
    expect(await stage.headOf(projectId)).toBe(head);
  }, 30_000);

  it("一条发布在跑的那一阵：读表是 running、停在挂住的那一步，之后的都没轮到；事件 started 的 traceId 等于响应头；挂到时限就按超时失败、线上没动、目录被删（规格 RL-50）", async () => {
    const { alice } = stage;
    const { bindingId, head } = await ready(stage, "hang", declaration({ build: BUILD }));
    const at = mark(stage);
    stage.fake.script.push({ step: "step", commandIncludes: BUILD, outcome: "timeout" });
    try {
      const reply = await alice.release(bindingId, "req-release-hang");
      const id = releaseIdOf(reply);
      await waitFor("构建那一条命令", () => sawCommand(stage, BUILD, at));
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({
        status: "running",
        step: "build",
        occupied_binding_id: bindingId,
      });
      expect(row?.steps.map((step) => step.status)).toEqual([
        "passed",
        "running",
        "pending",
        "pending",
        "pending",
        "pending",
        "pending",
      ]);
      const events = await deployEvents(db(), "deploy.release.started", id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        source: "deploy",
        subject: id,
        payload: { releaseId: id, bindingId, commit: head, trigger: "person", actorId: alice.id },
        trace_id: "req-release-hang",
      });
      expect(reply.requestId).toBe("req-release-hang");

      // 拨到构建的时限（600 秒）：这一步按超时失败，切换之前处置——线上没动、目录删掉。
      await stage.advance(600_000);
      const failed = await releaseRow(db(), id);
      expect(failed).toMatchObject({
        status: "failed",
        step: "build",
        switched_back: false,
        occupied_binding_id: null,
      });
      expect(failed?.reason).toBe("构建没有成，线上没动：构建超过了时限");
      expect(failed?.steps.map((step) => step.status)).toEqual([
        "passed",
        "failed",
        "pending",
        "pending",
        "pending",
        "pending",
        "pending",
      ]);
      expect(scriptsSince(stage, at)).not.toContain("switch");
      expect(scriptsSince(stage, at)).not.toContain("restart");
      expect(scriptsSince(stage, at)).toContain("discard");
      expect((await bindingRow(db(), bindingId))?.deployed_commit).toBe("");
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);
});

describe("同时只跑一个（规格 RL-37）", () => {
  it("同工程两条绑定（两台服务器）：第一条挂在构建时第二条 409；同一台服务器的另一个工程也 409；记录不多；收场之后又能发", async () => {
    const { alice, chief } = stage;
    const first = await ready(stage, "mutex", declaration({ build: BUILD }));
    const secondServer = await chief.server(fresh("mutex-srv-2"), {
      connection: ownHost("mutex-2"),
    });
    const secondBinding = bindingIdOf(await chief.bind(first.projectId, secondServer));
    const otherProject = await alice.newProject(fresh("mutex-proj-2"));
    await stage.pushFiles(otherProject, { "nexus.deploy.json": declaration({ build: BUILD }) });
    const sameServerBinding = bindingIdOf(await chief.bind(otherProject, first.serverId));

    const at = mark(stage);
    stage.fake.script.push({ step: "step", commandIncludes: BUILD, outcome: "timeout" });
    try {
      expect((await alice.release(first.bindingId)).status).toBe(202);
      await waitFor("构建那一条命令", () => sawCommand(stage, BUILD, at));
      const before = await releaseCount(db());
      for (const id of [secondBinding, sameServerBinding]) {
        const reply = await alice.release(id);
        expect(reply.status).toBe(409);
        expect(reply.error?.code).toBe("deploy_release_in_flight");
      }
      // 什么都不落：在跑的还是那一条。
      expect(await releaseCount(db())).toBe(before);
    } finally {
      stage.fake.script.pop();
    }
    await stage.advance(600_000);
    expect((await alice.release(secondBinding)).status).toBe(202);
    await stage.settled();
  }, 30_000);

  it("库里那一道（审查 D-10 的 B01）：预检的「在途」那一问换成恒回没有，第二次发起走到落库——同工程另一台、同台另一工程都撞上部分唯一索引，照样 409 deploy_release_in_flight、什么都不落", async () => {
    const local = await stageDeploy(db(), {
      repo: noPreflightMutexRepo(),
      dataDir: join(stage.dataDir, "db-mutex"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const { alice, chief } = local;
      const first = await ready(local, "dbmutex", declaration({ build: BUILD }));
      const secondServer = await chief.server(fresh("dbmutex-srv-2"), {
        connection: ownHost("dbmutex-2"),
      });
      const secondBinding = bindingIdOf(await chief.bind(first.projectId, secondServer));
      const otherProject = await alice.newProject(fresh("dbmutex-proj-2"));
      await local.pushFiles(otherProject, { "nexus.deploy.json": declaration() });
      const sameServerBinding = bindingIdOf(await chief.bind(otherProject, first.serverId));

      const at = mark(local);
      local.fake.script.push({
        host: first.host.host,
        step: "step",
        commandIncludes: BUILD,
        outcome: "hang",
      });
      try {
        expect((await alice.release(first.bindingId)).status).toBe(202);
        await waitFor("构建那一条命令", () => sawCommand(local, BUILD, at));
        const before = await releaseCount(db());
        // 预检放行了（它那一问被换成恒回没有）：拦住的是 INSERT 撞上的两条部分唯一索引。
        for (const id of [secondBinding, sameServerBinding]) {
          const reply = await alice.release(id);
          expect(reply.status).toBe(409);
          expect(reply.error?.code).toBe("deploy_release_in_flight");
        }
        expect(await releaseCount(db())).toBe(before);
      } finally {
        local.fake.script.pop();
      }
      local.fake.releaseHanging();
      await local.settled();
      // 在途收场之后库里没有在跑的行：又能发。
      expect((await alice.release(secondBinding)).status).toBe(202);
      await local.settled();
    } finally {
      await local.stop();
    }
  }, 60_000);
});

/** 预检那一问「有没有在途的」换成恒回没有的仓储（其余照真）：逼发起走到落库那一段，验库里那一道。 */
function noPreflightMutexRepo(): DeployRepo {
  const real = createDeployRepo();
  return new Proxy(real, {
    get(target, property: keyof DeployRepo) {
      if (property === "hasRunning") return async () => false;
      const value = target[property];
      return typeof value === "function"
        ? (...args: unknown[]) => (value as (...inner: unknown[]) => unknown).apply(target, args)
        : value;
    },
  }) as DeployRepo;
}

describe("在途的发布进行时的改动（规格 RL-24、RL-57）", () => {
  it("停在构建时停用这条绑定：发布照常跑到成功、发成的提交更新，健康停在 disabled；改开关照常；移除 409；恢复后下一轮探测健康有值", async () => {
    const { alice, chief } = stage;
    const { bindingId, head, host } = await ready(stage, "inflight", declaration({ build: BUILD }));
    stage.fake.script.push({
      host: host.host,
      step: "step",
      commandIncludes: BUILD,
      outcome: "hang",
    });
    const at = mark(stage);
    const id = releaseIdOf(await alice.release(bindingId));
    await waitFor("构建那一条命令", () => sawCommand(stage, BUILD, at));
    try {
      expect((await chief.disable(bindingId)).status).toBe(200);
      expect((await chief.autoRelease(bindingId, true)).status).toBe(200);
      expect(await bindingRow(db(), bindingId)).toMatchObject({
        enabled: false,
        health: "disabled",
        auto_release: true,
      });
      const refused = await chief.remove(bindingId);
      expect(refused.status).toBe(409);
      expect(refused.error?.code).toBe("deploy_release_in_flight");
    } finally {
      stage.fake.script.pop();
    }
    stage.fake.releaseHanging();
    await stage.settled();
    expect(await releaseRow(db(), id)).toMatchObject({ status: "succeeded" });
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      enabled: false,
      deployed_commit: head,
      health: "disabled",
    });

    expect((await chief.enable(bindingId)).status).toBe(200);
    // 恢复之后健康先回到待探测（审查 D-05，2026-12-01），不再写着「已停用」；下一轮探测才有值。
    expect((await bindingRow(db(), bindingId))?.health).toBe("unknown");
    await stage.advance(60_000);
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      enabled: true,
      health: "healthy",
      ahead: false,
    });
  }, 30_000);
});
