import { createFakeFiles, localOf } from "@nexus/deploy";
import type { DatabaseHandle, Db } from "@nexus/db";
import { GitError, createGitRunner, type GitRunner } from "@nexus/projects";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindingIdOf, releaseIdOf, releaseRow } from "./testing/deploy-tables.ts";
import { APP_ROOT, declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { capability, fresh, ownHost, realDirs } from "./testing/deploy-flow.ts";
import {
  TWO_PATHS,
  dataDeclaration,
  deployed,
  locationOf,
  projectOf,
  readMap,
} from "./testing/data-map-stage.ts";
import { createTestDatabase, dumpWarnings, type Reply } from "./testing/kit.ts";

/**
 * 数据声明从哪一份提交里读、读不到怎么回（规格 DM-10 到 DM-13；设计 13「数据声明」）、数据根目录（规格 DM-14；设计 13 裁决 1）。
 * 工程是真的 git 裸仓、文件用系统的 git 推；执行器是数据服务器套假执行器。等条件用 whenIdle，不睡固定时长。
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

describe("声明从哪一份提交里读、读不到怎么回（规格 DM-12、DM-13）", () => {
  it("发甲再发乙：declaration.commit 是乙、paths 是乙的；一键回退成功后是甲和甲的（回退也是一次发成，发成即量跟着走）", async () => {
    const projectId = await stage.alice.newProject(fresh("dm12-proj"));
    const a = await stage.pushFiles(projectId, {
      "nexus.deploy.json": declaration(),
      "nexus.data.json": TWO_PATHS,
    });
    const serverId = await stage.chief.server(fresh("dm12-srv"), { connection: ownHost("dm12") });
    const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
    releaseOk(await stage.alice.release(bindingId));
    await stage.settled();
    const b = await stage.pushFiles(projectId, {
      "nexus.data.json": dataDeclaration([
        ["data/app.db", "file"],
        ["files/pdfs", "dir"],
        ["extra.json", "file"],
      ]),
    });
    releaseOk(await stage.alice.release(bindingId));
    await stage.settled();
    const now = locationOf(
      projectOf(await readMap(stage, stage.alice, projectId), projectId),
      bindingId,
    );
    expect(now.declaration).toMatchObject({ source: "deployed", commit: b });
    expect(now.paths.map((path) => path.path)).toEqual(["data/app.db", "files/pdfs", "extra.json"]);

    releaseOk(await stage.alice.rollback(bindingId));
    await stage.settled();
    const back = locationOf(
      projectOf(await readMap(stage, stage.alice, projectId), projectId),
      bindingId,
    );
    expect(back.declaration).toMatchObject({ source: "deployed", commit: a });
    expect(back.paths.map((path) => path.path)).toEqual(["data/app.db", "files/pdfs"]);
  }, 90_000);

  it("提交一份声明、发一次：落点里 declaration.paths 逐条是它（含备注以外的两个键）；平台上没有任何写声明的路由（并入 DM-01）", async () => {
    const spot = await deployed(stage, "dm10", TWO_PATHS);
    const location = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(location.declaration).toEqual({
      source: "deployed",
      commit: spot.head,
      paths: [
        { path: "data/app.db", kind: "file", note: "主库；每夜热备两份" },
        { path: "files/pdfs", kind: "dir", note: "上传的PDF；来源是网页上传" },
      ],
      reason: "",
    });
    for (const method of ["PUT", "POST", "PATCH"]) {
      const reply = await stage.chief.request(
        `/api/v1/projects/${spot.projectId}/data-declaration`,
        { method, body: {} },
      );
      expect(reply.status, method).toBe(404);
    }
  }, 60_000);

  it.each([
    ["发成的提交里没有声明文件", null, "missing", "这一版没有声明数据路径"],
    [
      "kind 写错",
      JSON.stringify({ paths: [{ path: "x", kind: "directory", note: "" }] }),
      "invalid",
      "这一版的数据声明不合形",
    ],
  ])(
    "%s：source 是 %s、paths 空、reason 那一句；measuredAt 照样有（服务器是通的）",
    async (_label, data, source, reason) => {
      const spot = await deployed(stage, `dm13-${String(source)}`, data as string | null);
      const location = locationOf(
        projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(location.declaration).toEqual({ source, commit: spot.head, paths: [], reason });
      expect(location.paths).toEqual([]);
      expect(location.measuredAt).not.toBe("");
      expect(location.problem).toBe("");
    },
    60_000,
  );

  it("git 执行器读声明失败（不是「文件不在」）：unreadable；git 的标准错误原文不进回应", async () => {
    const real = createGitRunner();
    const stderr = "fatal: dz-repo-internal /srv/repos/x.git bad object";
    const git: GitRunner = {
      async run(args, cwd) {
        // 读声明那一条是 `show <提交>:nexus.data.json`；别的（部署声明、推文件）照真跑。
        if (args.includes("show") && args.some((arg) => arg.endsWith(":nexus.data.json"))) {
          throw new GitError({
            args,
            exitCode: 128,
            stderr,
            timedOut: true,
            timeoutMs: 30_000,
            cause: undefined,
          });
        }
        return real.run(args, cwd);
      },
    };
    const local = await stageDeploy(db(), {
      dataDir: join(stage.dataDir, "gitfail"),
      projectsRoot: stage.projectsRoot,
      git,
    });
    try {
      const spot = await deployed(local, "gitfail");
      const map = await readMap(local, local.alice, spot.projectId);
      const location = locationOf(projectOf(map, spot.projectId), spot.bindingId);
      expect(location.declaration).toEqual({
        source: "unreadable",
        commit: spot.head,
        paths: [],
        reason: "声明读不出来，下一轮再试",
      });
      expect(location.measuredAt).not.toBe("");
      expect(JSON.stringify(map)).not.toContain("dz-repo-internal");
      expect(JSON.stringify(map)).not.toContain("bad object");
    } finally {
      await local.stop();
    }
  }, 60_000);

  it("一份声明一条路径都没有：deployed、paths 空；这台服务器照样被问一遍（一条空的命令——设计 13：命令成了 measured_at 照样更新），measuredAt 有", async () => {
    const callsBefore = stage.dataFake.calls.length;
    const spot = await deployed(stage, "dm10-empty", dataDeclaration([]));
    const location = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(location.declaration).toEqual({
      source: "deployed",
      commit: spot.head,
      paths: [],
      reason: "",
    });
    expect(location.paths).toEqual([]);
    expect(location.measuredAt).not.toBe("");
    expect(location.problem).toBe("");
    // 没有可问的路径时这条命令是空的（没有哪个落点进参数）：2026-12-04 集成实弹，原先以为不发。
    expect(
      stage.dataFake.calls
        .slice(callsBefore)
        .filter((call) => call.script === "measure" && call.host === spot.host.host),
    ).toEqual([{ host: spot.host.host, script: "measure", args: [], at: expect.any(Date) }]);
  }, 60_000);
});

describe("相对数据根目录（规格 DM-14；发布模块取码那一步建）", () => {
  it("发成一次：服务器上多了一个目录 `<应用根>/<工程编号>/data`（建在发布目录之后、取码之前）；服务单元里 NEXUS_DATA_ROOT 指向它", async () => {
    const spot = await deployed(stage, "dm14");
    const dataRoot = `${APP_ROOT}/${spot.projectId}/data`;
    const host = stage.fake.host(spot.host);
    expect(host.dirs.has(dataRoot), "取码那一步之前建了数据根目录").toBe(true);
    expect(host.unit).toContain(`Environment=NEXUS_DATA_ROOT=${dataRoot}`);
    const at = stage.fake.state.calls.findIndex(
      (call) => call.script === "mkdir" && call.args[0] === dataRoot,
    );
    expect(at, "数据根目录的 mkdir 在命令清单里").toBeGreaterThan(0);
    expect(stage.fake.state.calls[at - 1]).toMatchObject({
      script: "mkdir",
      args: [expect.stringContaining(`/releases/`)],
    });
    expect(stage.fake.state.calls[at + 1]?.script).toBe("fetch");
  }, 60_000);

  it.skipIf(!realDirs)(
    "落真目录：数据根目录是工程目录下和 releases、current 并列的一个真目录，不在任何一版的发布目录里；再发一版之后里面第一版时放的文件还在（盖不住已有符号链接的机器只验前一半）",
    async () => {
      const files = createFakeFiles(join(stage.dataDir, "dm14-real"));
      const local = await stageDeploy(db(), {
        files,
        dataDir: join(stage.dataDir, "dm14-real-app"),
        projectsRoot: stage.projectsRoot,
      });
      try {
        const projectId = await local.alice.newProject(fresh("dm14-real-proj"));
        await local.pushFiles(projectId, {
          "nexus.deploy.json": declaration(),
          "nexus.data.json": TWO_PATHS,
        });
        const serverId = await local.chief.server(fresh("dm14-real-srv"), {
          connection: ownHost("dm14-real"),
        });
        const bindingId = bindingIdOf(await local.chief.bind(projectId, serverId));
        releaseOk(await local.alice.release(bindingId));
        await local.settled();
        const projectDir = localOf(files, `${APP_ROOT}/${projectId}`);
        expect((await readdir(projectDir)).sort()).toEqual(["current", "data", "releases"]);
        await writeFile(
          join(projectDir, "data", "kept.txt"),
          "written after the first release\n",
          "utf8",
        );
        if (!capability.canReplaceLink) return;
        await local.pushFiles(projectId, { "README.md": "# v2\n" });
        releaseOk(await local.alice.release(bindingId));
        await local.settled();
        expect(await readFile(join(projectDir, "data", "kept.txt"), "utf8")).toBe(
          "written after the first release\n",
        );
      } finally {
        await local.stop();
      }
    },
    120_000,
  );

  it("取码那一步建不了数据根目录：发布失败在取码、原因说「建不了数据根目录」；落点仍是没发成过的样子", async () => {
    const projectId = await stage.alice.newProject(fresh("dm14-mk-proj"));
    await stage.pushFiles(projectId, {
      "nexus.deploy.json": declaration(),
      "nexus.data.json": TWO_PATHS,
    });
    const host = ownHost("dm14-mk");
    const serverId = await stage.chief.server(fresh("dm14-mk-srv"), { connection: host });
    const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
    const dataRoot = `${APP_ROOT}/${projectId}/data`;
    stage.fake.script.push({
      host: host.host,
      step: "mkdir",
      commandIncludes: dataRoot,
      outcome: "fail",
      times: 1,
    });
    const releaseId = releaseIdOf(await stage.alice.release(bindingId));
    await stage.settled();
    stage.fake.script.pop();
    const row = await releaseRow(db(), releaseId);
    expect(row).toMatchObject({
      status: "failed",
      step: "fetch",
      reason: "取码没有成，线上没动：服务器上建不了数据根目录",
    });
    const location = locationOf(
      projectOf(await readMap(stage, stage.alice, projectId), projectId),
      bindingId,
    );
    expect(location).toMatchObject({ deployedCommit: "", declaration: { source: "not_deployed" } });
  }, 60_000);
});

function releaseOk(reply: Reply): void {
  if (reply.status !== 202) {
    throw new Error(
      `发起没有回 202：${String(reply.status)} ${JSON.stringify(reply.body)}\n${dumpWarnings(stage.app)}`,
    );
  }
}
