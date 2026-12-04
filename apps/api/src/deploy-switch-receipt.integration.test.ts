import type { DatabaseHandle, Db } from "@nexus/db";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_ROOT, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { bindingRow, deployEvents, logRows, releaseRow } from "./testing/deploy-tables.ts";
import { mark, releaseAgain, scriptsSince, since, withPrevious } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 切换命令没有带回退出码 0（规格 RL-45 勘误，审查 D-02；2026-12-01）：超时、被拒、回非零都先用只读的 readlink 问一次
 * 「当前」指向哪，再定处置——绝不删掉「当前」正指着的目录。平台把结论记在 failureKind 上（编排者同日补充裁定）。
 * 远端是仓里的假服务器：failAfter 让切换「真执行了之后回失败」，演服务器做完改名连接才断的那一种。
 */

const HEAVY = "线上可能不可用，需要人上机";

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

describe("切换命令没有带回退出码 0：先问一次「当前」再定处置", () => {
  it("服务器其实已经切了（真执行了之后回失败）：当成已切换——自动切回上一版；failed、switchedBack 真、failureKind 是 switched_back，原因说已切回；「当前」指回上一版，这次的目录还在", async () => {
    const { projectId, bindingId, head, host, firstRelease } = await withPrevious(
      stage,
      "receipt-lost",
    );
    const at = mark(stage);
    // 只让第一次切换（切到新目录）丢回执；回退那次切换照常。
    stage.fake.script.push({ host: host.host, step: "switch", outcome: "failAfter", times: 1 });
    try {
      const id = await releaseAgain(stage, projectId, bindingId);
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({
        status: "failed",
        step: "switch",
        switched_back: true,
        failure_kind: "switched_back",
      });
      expect(row?.reason).toBe(`切换没有成，已切回上一版（${head.slice(0, 7)}），线上是上一版`);
      // 切换这一步本身记失败（它的回执没有回来）；之后的重启、健康检查没轮到，是回退那一段自己做的。
      expect(row?.steps.map((step) => step.status)).toEqual([
        "passed",
        "skipped",
        "skipped",
        "failed",
        "pending",
        "pending",
        "pending",
      ]);
      // 远端：切换（回执丢了）→ 问一次「当前」→ 确认上一版的目录在 → 切回 → 重启 → 健康检查；没有丢弃。
      // （2026-12-04 T-0097，规格 DM-14：取码前先建数据根目录，mkdir 多一次。）
      expect(scriptsSince(stage, at)).toEqual([
        "mkdir",
        "mkdir",
        "fetch",
        "switch",
        "readlink",
        "step",
        "switch",
        "restart",
        "health",
      ]);
      expect(
        since(stage, at)
          .filter((call) => call.script === "switch")
          .map((call) => call.args[1]),
      ).toEqual([`releases/${id}`, `releases/${firstRelease}`]);
      const server = stage.fake.host(host);
      expect(server.current).toBe(`releases/${firstRelease}`);
      expect(server.dirs.has(`${APP_ROOT}/${projectId}/releases/${id}`)).toBe(true);
      expect(await bindingRow(db(), bindingId)).toMatchObject({
        deployed_commit: head,
        last_release_id: id,
      });
      // 接口上直接说得出是哪一种（页面按它说那一句）。
      const detail = await stage.alice.detail(id);
      expect((detail.body as { release: { failureKind: string } }).release.failureKind).toBe(
        "switched_back",
      );
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);

  it("回非零而「当前」没动：没切——线上没动、这次的目录删了；failed、switchedBack 假、failureKind 是 untouched（线上有上一版的那一种，审查 D-10 的 B13）", async () => {
    const { projectId, bindingId, head, host, firstRelease } = await withPrevious(
      stage,
      "receipt-kept",
    );
    const at = mark(stage);
    stage.fake.script.push({ host: host.host, step: "switch", outcome: "fail" });
    try {
      const id = await releaseAgain(stage, projectId, bindingId);
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({
        status: "failed",
        step: "switch",
        switched_back: false,
        failure_kind: "untouched",
      });
      expect(row?.reason).toBe("切换没有成，线上没动");
      // （2026-12-04 T-0097，规格 DM-14：取码前先建数据根目录，mkdir 多一次。）
      expect(scriptsSince(stage, at)).toEqual([
        "mkdir",
        "mkdir",
        "fetch",
        "switch",
        "readlink",
        "discard",
      ]);
      const server = stage.fake.host(host);
      expect(server.current).toBe(`releases/${firstRelease}`);
      expect(server.dirs.has(`${APP_ROOT}/${projectId}/releases/${id}`)).toBe(false);
      expect(await bindingRow(db(), bindingId)).toMatchObject({
        deployed_commit: head,
        last_release_id: id,
      });
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);

  it("切换之后问不出来（连不上）：不删这次的目录；failed、switchedBack 假、failureKind 是 unconfirmed，原因照实说没有确认、带最重的那句", async () => {
    const { projectId, bindingId, host } = await withPrevious(stage, "receipt-unknown");
    const at = mark(stage);
    stage.fake.script.push(
      { host: host.host, step: "switch", outcome: "failAfter" },
      { host: host.host, step: "readlink", outcome: "unreachable" },
    );
    try {
      const id = await releaseAgain(stage, projectId, bindingId);
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({
        status: "failed",
        step: "switch",
        switched_back: false,
        failure_kind: "unconfirmed",
      });
      const reason = `切换的结果没有确认（连不上这台服务器）：${HEAVY}`;
      expect(row?.reason).toBe(reason);
      // 只问了那一次；没有丢弃、没有切回（线上是哪一版都不知道，不能盲动）。
      // （2026-12-04 T-0097，规格 DM-14：取码前先建数据根目录，mkdir 多一次。）
      expect(scriptsSince(stage, at)).toEqual(["mkdir", "mkdir", "fetch", "switch", "readlink"]);
      const server = stage.fake.host(host);
      expect(server.current).toBe(`releases/${id}`);
      expect(server.dirs.has(`${APP_ROOT}/${projectId}/releases/${id}`)).toBe(true);
      expect((await deployEvents(db(), "deploy.release.failed", id))[0]?.payload).toMatchObject({
        step: "switch",
        switchedBack: false,
      });
      expect((await logRows(db(), id)).at(-1)?.text).toBe(`发布没有成：${reason}`);
      const detail = await stage.alice.detail(id);
      expect((detail.body as { release: { failureKind: string } }).release.failureKind).toBe(
        "unconfirmed",
      );
    } finally {
      stage.fake.script.pop();
      stage.fake.script.pop();
    }
  }, 30_000);

  it("编排文件里的条目 times 也生效（审查 D-11）：健康检查只头一次不回，切回之后那一次通过——记已切回", async () => {
    const scriptFile = join(stage.dataDir, "switch-receipt-script.json");
    const local = await stageDeploy(db(), {
      scriptFile,
      dataDir: join(stage.dataDir, "switch-receipt"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const { projectId, bindingId, head, host, firstRelease } = await withPrevious(
        local,
        "receipt-file",
      );
      await writeFile(
        scriptFile,
        JSON.stringify([{ host: host.host, step: "health", outcome: "fail", times: 1 }]),
        "utf8",
      );
      const id = await releaseAgain(local, projectId, bindingId);
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({
        status: "failed",
        step: "health",
        switched_back: true,
        failure_kind: "switched_back",
      });
      expect(row?.reason).toBe(`健康检查没有成，已切回上一版（${head.slice(0, 7)}），线上是上一版`);
      expect(local.fake.host(host).current).toBe(`releases/${firstRelease}`);
    } finally {
      await local.stop();
    }
  }, 30_000);
});
