import type { DatabaseHandle, Db } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import {
  bindingRow,
  deployEvents,
  logRows,
  releaseIdOf,
  releaseRow,
} from "./testing/deploy-tables.ts";
import {
  BUILD,
  mark,
  ready,
  releaseAgain,
  sawCommand,
  scriptsSince,
  since,
  withPrevious,
} from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 失败之后怎么回退、每一步的时限（规格 RL-45、RL-50）：切换之后失败、线上有上一版的自动切回；第一次发布、
 * 切回后仍不健康、上一版的目录不在了都是「没能切回」的最重的话。远端是仓里的假服务器，时限靠注入的时钟拨表。
 * 切换命令自己没有带回退出码 0 的三种处置（审查 D-02）在 deploy-switch-receipt。
 */

const HEAVY = "线上可能不可用，需要人上机";
const NOT_BACK = (step: string): string => `${step}没有成，而且没能切回上一版：${HEAVY}`;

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

describe("切换之后失败（规格 RL-45）", () => {
  it("第一次发布健康检查就不回：failed、switchedBack 假、failureKind 是 not_switched_back、原因是最重的那句；只切换了一次、没有切回；线上没有发成的提交", async () => {
    const { alice } = stage;
    const { projectId, serverId, bindingId, head, host } = await ready(stage, "first-bad");
    const at = mark(stage);
    stage.fake.script.push({ host: host.host, step: "health", outcome: "fail" });
    try {
      const id = releaseIdOf(await alice.release(bindingId));
      await stage.settled();
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({
        status: "failed",
        step: "health",
        switched_back: false,
        failure_kind: "not_switched_back",
      });
      expect(row?.reason).toBe(NOT_BACK("健康检查"));
      // 走到健康检查就停：之后没有切回、没有重启、没有收尾。
      // （2026-12-04 T-0097，规格 DM-14：取码前先建数据根目录，mkdir 多一次。）
      expect(scriptsSince(stage, at)).toEqual([
        "mkdir",
        "mkdir",
        "fetch",
        "switch",
        "unit",
        "restart",
        "health",
      ]);
      expect(scriptsSince(stage, at)).not.toContain("prune");
      const events = await deployEvents(db(), "deploy.release.failed", id);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toEqual({
        releaseId: id,
        projectId,
        serverId,
        commit: head,
        trigger: "person",
        step: "health",
        switchedBack: false,
        actorId: alice.id,
      });
      expect((await logRows(db(), id)).at(-1)?.text).toBe(`发布没有成：${NOT_BACK("健康检查")}`);
      expect(await bindingRow(db(), bindingId)).toMatchObject({
        deployed_commit: "",
        health: "not_deployed",
        last_release_id: id,
      });
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);

  it("线上有上一版、健康检查不回：依次收到切换、重启、切回、重启；failed、switchedBack 真，原因说已切回上一版；发成的提交还是上一版", async () => {
    const { projectId, bindingId, head, host, firstRelease } = await withPrevious(stage, "back-ok");
    const at = mark(stage);
    stage.fake.script.push({ host: host.host, step: "health", outcome: "fail", times: 1 });
    try {
      const id = await releaseAgain(stage, projectId, bindingId);
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({
        status: "failed",
        step: "health",
        switched_back: true,
        failure_kind: "switched_back",
      });
      expect(row?.reason).toBe(`健康检查没有成，已切回上一版（${head.slice(0, 7)}），线上是上一版`);
      // 声明没变：两次都不重写服务单元。（2026-12-04 T-0097，规格 DM-14：取码前先建数据根目录，mkdir 多一次。）
      expect(scriptsSince(stage, at)).toEqual([
        "mkdir",
        "mkdir",
        "fetch",
        "switch",
        "restart",
        "health",
        "step",
        "switch",
        "restart",
        "health",
      ]);
      const projectDir = `/srv/apps/${projectId}`;
      expect(
        since(stage, at)
          .filter((call) => call.script === "switch")
          .map((call) => call.args),
      ).toEqual([
        [projectDir, `releases/${id}`],
        [projectDir, `releases/${firstRelease}`],
      ]);
      expect(await bindingRow(db(), bindingId)).toMatchObject({
        deployed_commit: head,
        last_release_id: id,
        health: "healthy",
      });
      expect((await deployEvents(db(), "deploy.release.failed", id))[0]?.payload).toMatchObject({
        step: "health",
        switchedBack: true,
      });
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);

  it("切回之后健康检查也不回：switchedBack 假、最重的那句；切换两次、重启两次；发成的提交还是上一版", async () => {
    const { projectId, bindingId, head, host } = await withPrevious(stage, "back-bad");
    const at = mark(stage);
    stage.fake.script.push({ host: host.host, step: "health", outcome: "fail" });
    try {
      const id = await releaseAgain(stage, projectId, bindingId);
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({
        status: "failed",
        step: "health",
        switched_back: false,
        failure_kind: "not_switched_back",
      });
      expect(row?.reason).toBe(NOT_BACK("健康检查"));
      const scripts = scriptsSince(stage, at);
      expect(scripts.filter((script) => script === "switch")).toHaveLength(2);
      expect(scripts.filter((script) => script === "restart")).toHaveLength(2);
      expect(scripts.filter((script) => script === "health")).toHaveLength(2);
      expect((await bindingRow(db(), bindingId))?.deployed_commit).toBe(head);
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);

  it("上一版的目录不在了：不切回（切过去等于指到一个空目录），switchedBack 假、最重的那句；只切换了一次", async () => {
    const { projectId, bindingId, head, host } = await withPrevious(stage, "gone");
    const at = mark(stage);
    // 回退之前那一条「上一版的目录还在不在」是 step 脚本带一个 true；让它回非零。
    stage.fake.script.push({
      host: host.host,
      step: "step",
      commandIncludes: " true",
      outcome: "fail",
    });
    stage.fake.script.push({ host: host.host, step: "health", outcome: "fail", times: 1 });
    try {
      const id = await releaseAgain(stage, projectId, bindingId);
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({
        status: "failed",
        step: "health",
        switched_back: false,
        failure_kind: "not_switched_back",
      });
      expect(row?.reason).toBe(NOT_BACK("健康检查"));
      expect(scriptsSince(stage, at).filter((script) => script === "switch")).toHaveLength(1);
      expect((await bindingRow(db(), bindingId))?.deployed_commit).toBe(head);
    } finally {
      stage.fake.script.pop();
      stage.fake.script.pop();
    }
  }, 30_000);
});

describe("每一步的时限和总时限（规格 RL-50）", () => {
  it("取码挂到 120 秒、切换挂到 30 秒、健康检查挂到 60 秒：各自那一步按超时失败，这一步用了恰好那么久", async () => {
    const { alice } = stage;
    const cases: Array<[string, "upload" | "switch" | "health", string, number]> = [
      ["fetch", "upload", "取码没有成，线上没动：取码超过了 120 秒的时限", 120_000],
      ["switch", "switch", "切换没有成，线上没动：切换超过了时限", 30_000],
      ["health", "health", NOT_BACK("健康检查"), 60_000],
    ];
    for (const [index, [step, scripted, reason, ms]] of cases.entries()) {
      const { bindingId, host } = await ready(stage, `timeout-${String(index + 1)}`);
      const at = mark(stage);
      const uploadsBefore = stage.fake.uploads.length;
      stage.fake.script.push({ host: host.host, step: scripted, outcome: "timeout" });
      try {
        const id = releaseIdOf(await alice.release(bindingId));
        // 等那一条挂住的命令真收到了再拨表：挂是挂在注入的定时器上的。
        await waitFor(`${step} 那一条命令`, () =>
          scripted === "upload"
            ? stage.fake.uploads.length > uploadsBefore
            : since(stage, at).some((call) => call.script === scripted),
        );
        await stage.advance(ms);
        await stage.settled();
        const row = await releaseRow(db(), id);
        expect(row, step).toMatchObject({
          status: "failed",
          step,
          switched_back: false,
          failure_kind: step === "health" ? "not_switched_back" : "untouched",
        });
        expect(row?.reason, step).toBe(reason);
        const record = row?.steps.find((item) => item.name === step);
        expect(
          Date.parse(record?.finishedAt ?? "") - Date.parse(record?.startedAt ?? ""),
          step,
        ).toBe(ms);
      } finally {
        stage.fake.script.pop();
      }
    }
  }, 60_000);

  it("每一步都没超时、加起来过了总时限：构建挂到总时限那一刀，这一步失败、线上没动；句子里的分钟数跟着构造参数走", async () => {
    const local = await stageDeploy(db(), {
      tuning: { totalMs: 5 * 60_000 },
      dataDir: join(stage.dataDir, "total"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const { bindingId, host } = await ready(local, "total", declaration({ build: BUILD }));
      const at = mark(local);
      local.fake.script.push({
        host: host.host,
        step: "step",
        commandIncludes: BUILD,
        outcome: "hang",
      });
      try {
        const id = releaseIdOf(await local.alice.release(bindingId));
        await waitFor("构建那一条命令", () => sawCommand(local, BUILD, at));
        await local.advance(5 * 60_000);
        await local.settled();
        const row = await releaseRow(db(), id);
        expect(row).toMatchObject({ status: "failed", step: "build", switched_back: false });
        expect(row?.reason).toBe("构建没有成，线上没动：超过了 5 分钟的总时限");
        expect(scriptsSince(local, at)).not.toContain("switch");
        expect(scriptsSince(local, at)).toContain("discard");
      } finally {
        local.fake.script.pop();
      }
    } finally {
      await local.stop();
    }
  }, 60_000);

  it("总时限到了也得把线上切回去：健康检查挂到总时限，回退那几支照跑，switchedBack 真", async () => {
    const local = await stageDeploy(db(), {
      tuning: { totalMs: 5 * 60_000 },
      dataDir: join(stage.dataDir, "total-back"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const { projectId, bindingId, head, host, firstRelease } = await withPrevious(
        local,
        "deadline",
      );
      const at = mark(local);
      local.fake.script.push({ host: host.host, step: "health", outcome: "hang", times: 1 });
      try {
        await local.pushFiles(projectId, { "README.md": "# 再发一次\n" });
        const id = releaseIdOf(await local.alice.release(bindingId));
        await waitFor("健康检查那一条命令", () => sawCommand(local, "/api/health", at));
        await local.advance(5 * 60_000);
        await local.settled();
        const row = await releaseRow(db(), id);
        expect(row).toMatchObject({ status: "failed", step: "health", switched_back: true });
        expect(row?.reason).toContain("已切回上一版");
        const switches = since(local, at).filter((call) => call.script === "switch");
        expect(switches.map((call) => call.args[1])).toEqual([
          `releases/${id}`,
          `releases/${firstRelease}`,
        ]);
        expect(head).toBe((await bindingRow(db(), bindingId))?.deployed_commit);
      } finally {
        local.fake.script.pop();
      }
    } finally {
      await local.stop();
    }
  }, 60_000);
});
