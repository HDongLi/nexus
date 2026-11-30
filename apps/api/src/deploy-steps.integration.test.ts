import { renderUnit } from "@nexus/deploy";
import type { DatabaseHandle, Db } from "@nexus/db";
import { createGitRunner, type GitRunner } from "@nexus/projects";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_ROOT, declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { logRows, releaseIdOf, releaseRow } from "./testing/deploy-tables.ts";
import {
  APPLY,
  BUILD,
  LIST,
  mark,
  MIGRATING,
  ready,
  sawCommand,
  scriptsSince,
  since,
} from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 七步里各自的失败与留痕（规格 RL-40 到 RL-42、RL-44、RL-46）：取码、构建、迁移、写单元、健康检查、收尾。
 * 进程内的库加真路由；远端是仓里的假服务器。发起与发成的全貌在 deploy-release，失败后的回退在 deploy-rollback。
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

describe("取码（规格 RL-40）", () => {
  it("假执行器报落不全：取码失败、原因带「不完整」，之后六步没轮到，没收到切换、目录删掉；默认分支的提交号不变", async () => {
    const { alice } = stage;
    const { projectId, bindingId, head } = await ready(stage, "short");
    const at = mark(stage);
    stage.fake.script.push({ step: "fetch", outcome: "fail" });
    try {
      const id = releaseIdOf(await alice.release(bindingId));
      await stage.settled();
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({ status: "failed", step: "fetch", switched_back: false });
      expect(row?.reason).toBe("取码没有成，线上没动：传过去的包不完整");
      expect(row?.steps.slice(1).every((step) => step.status === "pending")).toBe(true);
      expect(scriptsSince(stage, at)).not.toContain("switch");
      expect(scriptsSince(stage, at)).toContain("discard");
      expect(await stage.headOf(projectId)).toBe(head);
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);

  it("git 对导出报错：取码失败（导不出来），之后六步没轮到；原始报错带着发布编号只进平台日志", async () => {
    const real = createGitRunner();
    const failing: GitRunner = {
      async run(args, cwd) {
        if (args.includes("archive"))
          throw new Error("zq-archive-failed: /srv/secret/bare.git: 权限不够");
        return real.run(args, cwd);
      },
    };
    const local = await stageDeploy(db(), {
      git: failing,
      dataDir: join(stage.dataDir, "export"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const { bindingId } = await ready(local, "export");
      const id = releaseIdOf(await local.alice.release(bindingId));
      await local.settled();
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({ status: "failed", step: "fetch", switched_back: false });
      expect(row?.reason).toBe("取码没有成，线上没动：要发的提交导不出来");
      expect(row?.steps.slice(1).every((step) => step.status === "pending")).toBe(true);
      // 报错的原文带着发布编号进了平台日志，没有进步骤日志、没有进记录（规格 RL-49、RL-06）。
      const logged = local.app.log
        .entries()
        .filter((entry) => JSON.stringify(entry).includes("zq-archive-failed"));
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.some((entry) => entry.releaseId === id)).toBe(true);
      expect(
        (await logRows(db(), id)).some((line) => line.text.includes("zq-archive-failed")),
      ).toBe(false);
      expect(JSON.stringify(row)).not.toContain("zq-archive-failed");
    } finally {
      await local.stop();
    }
  }, 30_000);
});

describe("构建与迁移（规格 RL-41、RL-42）", () => {
  it("必败的构建：失败、step 是构建、switchedBack 假，没收到切换和重启，目录删掉；标准错误的原文不进步骤日志", async () => {
    const { alice } = stage;
    const { bindingId } = await ready(stage, "build-fail", declaration({ build: BUILD }));
    const at = mark(stage);
    stage.fake.script.push({
      step: "step",
      commandIncludes: BUILD,
      outcome: "fail",
      stderr: "zq-build-stderr /srv/secret/path",
    });
    try {
      const id = releaseIdOf(await alice.release(bindingId));
      await stage.settled();
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({ status: "failed", step: "build", switched_back: false });
      expect(row?.reason).toBe("构建没有成，线上没动：构建没有跑成");
      expect(scriptsSince(stage, at)).not.toContain("switch");
      expect(scriptsSince(stage, at)).not.toContain("restart");
      expect(scriptsSince(stage, at)).toContain("discard");
      expect((await logRows(db(), id)).some((line) => line.text.includes("zq-build-stderr"))).toBe(
        false,
      );
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);

  it("声明带迁移：先在这次的发布目录里列出两个，再执行；两条都早于切换；步骤日志写了执行了哪两个", async () => {
    const { alice } = stage;
    const { projectId, bindingId, host } = await ready(stage, "migrate", MIGRATING);
    const at = mark(stage);
    stage.fake.host(host).migrations = ["001_a.sql", "002_b.sql"];
    stage.fake.script.push({
      step: "step",
      commandIncludes: APPLY,
      outcome: "ok",
      clearsMigrations: true,
    });
    try {
      const id = releaseIdOf(await alice.release(bindingId));
      await stage.settled();
      expect((await releaseRow(db(), id))?.steps[2]).toMatchObject({ status: "passed" });
      const calls = since(stage, at).filter((call) => call.script === "step");
      expect(calls.map((call) => call.args[1])).toEqual([LIST, APPLY]);
      // 都在这次的发布目录里，而且都在切换之前。
      for (const call of calls)
        expect(call.args[0]).toBe(`${APP_ROOT}/${projectId}/releases/${id}`);
      const order = scriptsSince(stage, at);
      expect(order.indexOf("switch")).toBeGreaterThan(order.lastIndexOf("step"));
      expect(stage.fake.host(host).migrations).toEqual([]);
      expect((await logRows(db(), id)).map((line) => line.text)).toContain(
        "执行了 2 个迁移：001_a.sql、002_b.sql",
      );
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);

  it("列出命令回非零：这一步失败、原因含「列不出来」、没收到切换；执行命令回非零：原因含「不倒退」；列出为空：跳过、留痕、没收到执行", async () => {
    const { alice } = stage;
    const { bindingId, host: own } = await ready(stage, "migrate-fail", MIGRATING);
    const host = stage.fake.host(own);
    const at = mark(stage);

    host.migrations = ["003_c.sql"];
    stage.fake.script.push({ step: "step", commandIncludes: "--pending", outcome: "fail" });
    const listFailed = releaseIdOf(await alice.release(bindingId));
    await stage.settled();
    const first = await releaseRow(db(), listFailed);
    expect(first).toMatchObject({ status: "failed", step: "migrate", switched_back: false });
    expect(first?.reason).toBe("迁移没有成，线上没动：待执行的迁移列不出来");
    stage.fake.script.pop();

    stage.fake.script.push({ step: "step", commandIncludes: APPLY, outcome: "fail" });
    const applyFailed = releaseIdOf(await alice.release(bindingId));
    await stage.settled();
    const second = await releaseRow(db(), applyFailed);
    expect(second).toMatchObject({ status: "failed", step: "migrate", switched_back: false });
    expect(second?.reason).toBe("迁移没有成，线上没动：迁移没有跑成；已经执行了的迁移不倒退");
    stage.fake.script.pop();

    host.migrations = [];
    const empty = releaseIdOf(await alice.release(bindingId));
    await stage.settled();
    const third = await releaseRow(db(), empty);
    expect(third?.status).toBe("succeeded");
    expect(third?.steps[2]).toMatchObject({ status: "skipped", reason: "没有待执行的迁移" });
    expect((await logRows(db(), empty)).map((line) => line.text)).toContain("没有待执行的迁移");
    // 执行的请求只收到过失败的那一次；切换只收到最后成功的那一次——前两条都停在迁移，没碰线上。
    expect(since(stage, at).filter((call) => call.args.includes(APPLY))).toHaveLength(1);
    expect(scriptsSince(stage, at).filter((script) => script === "switch")).toHaveLength(1);
  }, 30_000);
});

describe("重启与健康检查（规格 RL-44）", () => {
  it("第一次发布收到写单元，全文等于按声明生成的；第二次声明没变不收；声明变了再收", async () => {
    const { alice } = stage;
    const { projectId, bindingId } = await ready(stage, "unit");
    const at = mark(stage);
    const unitCalls = () => since(stage, at).filter((call) => call.script === "unit");
    const units = (): string[] => unitCalls().map((call) => call.args[1] ?? "");
    releaseIdOf(await alice.release(bindingId));
    await stage.settled();
    expect(units()).toHaveLength(1);
    expect(units()[0]).toBe(
      renderUnit({ appRoot: APP_ROOT, projectId, declaration: JSON.parse(declaration()) as never }),
    );
    expect(unitCalls()[0]?.args[0]).toMatch(/^nexus-app-[0-9a-f]{8}\.service$/);

    // 声明没变：不重写单元。
    await stage.pushFiles(projectId, { "README.md": "# 再发一次\n" });
    releaseIdOf(await alice.release(bindingId));
    await stage.settled();
    expect(units()).toHaveLength(1);

    // 声明变了（启动命令）：重写单元。只改端口不算——单元全文里没有端口，生成的全文一样就不重写。
    const changed = declaration({ start: "node dist/another.js" });
    await stage.pushFiles(projectId, { "nexus.deploy.json": changed });
    releaseIdOf(await alice.release(bindingId));
    await stage.settled();
    expect(units()).toHaveLength(2);
    expect(units()[1]).toBe(
      renderUnit({ appRoot: APP_ROOT, projectId, declaration: JSON.parse(changed) as never }),
    );
  }, 30_000);

  it("第 20 秒回 200：通过，步骤日志写「第 20 秒通过」", async () => {
    const { alice } = stage;
    const { bindingId } = await ready(stage, "slow-start");
    const at = mark(stage);
    stage.fake.script.push({ step: "health", outcome: "ok", okAfterMs: 20_000 });
    try {
      const id = releaseIdOf(await alice.release(bindingId));
      await waitFor("健康检查那一条命令", () => sawCommand(stage, "/api/health", at));
      expect((await releaseRow(db(), id))?.status).toBe("running");
      await stage.advance(20_000);
      const row = await releaseRow(db(), id);
      expect(row?.status).toBe("succeeded");
      expect(row?.steps[5]).toMatchObject({ status: "passed" });
      expect((await logRows(db(), id)).map((line) => line.text)).toContain("健康检查第 20 秒通过");
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);
});

describe("收尾（规格 RL-46）", () => {
  it("发三次：第三次的清理只删最早的第一个目录；清理报错：状态仍是成功、收尾一步失败", async () => {
    const { alice } = stage;
    const { projectId, bindingId, host: own } = await ready(stage, "prune");
    const ids: string[] = [];
    for (let round = 0; round < 3; round += 1) {
      // 每次发起前把钟拨一秒（2026-12-01 持续集成 #60 实弹）：现场的钟是冻结的，三条发布的发起时刻全一样，
      // 平台查「上一次发成的那条」（按发起时刻倒序）只能退到按编号比大小——收尾留下哪一条全看随机数
      // （本机碰巧对，Linux 上错）。真实环境里同一条绑定的发布被在途互斥串行化，发起时刻不会相同；这里照实情来。
      await stage.advance(1_000);
      await stage.pushFiles(projectId, { "README.md": `# round ${String(round)}\n` });
      ids.push(releaseIdOf(await alice.release(bindingId)));
      await stage.settled();
    }
    const host = stage.fake.host(own);
    const dirs = [...host.dirs.keys()].filter((dir) => dir.includes("/releases/")).sort();
    expect(dirs).toEqual(
      [
        `${APP_ROOT}/${projectId}/releases/${ids[1]}`,
        `${APP_ROOT}/${projectId}/releases/${ids[2]}`,
      ].sort(),
    );
    expect(host.current).toBe(`releases/${ids[2]}`);

    stage.fake.script.push({ host: own.host, step: "prune", outcome: "fail" });
    try {
      await stage.pushFiles(projectId, { "README.md": "# round 3\n" });
      const fourth = releaseIdOf(await alice.release(bindingId));
      await stage.settled();
      const row = await releaseRow(db(), fourth);
      expect(row?.status).toBe("succeeded");
      expect(row?.steps[6]).toMatchObject({ status: "failed" });
      expect(row?.steps[6]?.reason).toContain("没有清掉");
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);
});
