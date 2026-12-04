import {
  AUDIT_WHITELIST,
  LIST_SEPARATOR,
  type AuditShape,
  type FakeDataTop,
} from "@nexus/data-map";
import type { DatabaseHandle, Db } from "@nexus/db";
import { GitError, createGitRunner, type GitRunner } from "@nexus/projects";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindingIdOf, releaseIdOf } from "./testing/deploy-tables.ts";
import { APP_ROOT, declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { fresh, ownHost, type Ready } from "./testing/deploy-flow.ts";
import {
  TWO_PATHS,
  auditRound,
  dataDeclaration,
  deployed,
  locationOf,
  projectOf,
  readMap,
} from "./testing/data-map-stage.ts";
import { createTestDatabase, dumpWarnings, type Reply } from "./testing/kit.ts";
import { git } from "./testing/projects.ts";

/**
 * 完整性检查：长出来的大目录（规格 DM-40 到 DM-44；设计 13「审计那一台」）。发布目录的顶层由数据服务器按表演
 * （代码里的目录、白名单里的、够大的、不够大的、符号链接、量不到的）；「代码里的」对照的是发成那个提交的顶层名字（真 git 读）。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

const MB = 1024 * 1024;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

interface Placed extends Ready {
  releaseId: string;
}

/** 备一个工程（代码里有一个目录 src）、登记一台、绑上，先把这台上这个工程的发布目录顶层摆好，再发一次。 */
async function placed(
  app: DeployStage,
  prefix: string,
  top: FakeDataTop[],
  files: Record<string, string> = {},
): Promise<Placed> {
  const projectId = await app.alice.newProject(fresh(`${prefix}-proj`));
  const head = await app.pushFiles(projectId, {
    "nexus.deploy.json": declaration(),
    "nexus.data.json": TWO_PATHS,
    "README.md": "# hello\n",
    "src/index.js": "console.log('hi')\n",
    ...files,
  });
  const connection = ownHost(prefix);
  app.dataFake.location(connection.host, projectId).top = top;
  const serverId = await app.chief.server(fresh(`${prefix}-srv`), { connection });
  const bindingId = bindingIdOf(await app.chief.bind(projectId, serverId));
  const releaseId = releaseIdOf(await app.alice.release(bindingId));
  await app.settled();
  return { projectId, serverId, bindingId, head, host: connection, releaseId };
}

const auditOf = async (app: DeployStage, spot: Ready): Promise<AuditShape> =>
  locationOf(
    projectOf(await readMap(app, app.alice, spot.projectId), spot.projectId),
    spot.bindingId,
  ).audit;

/** 发成那一刻审计跑过一回，所以发成后的第一次读已经有 checkedAt；这里把时钟拨一格再量，好区分新旧。 */
async function reaudit(app: DeployStage, ms = 60_000): Promise<void> {
  app.clock.tick(ms);
  await auditRound(app);
}

describe("审计什么、怎么判长出来的（规格 DM-40、DM-41）", () => {
  it("顶层有代码里的 src、白名单里的 node_modules、300 MB 的 models、20 MB 的 tmp：findings 恰是 models 一项、300 MB", async () => {
    const spot = await placed(stage, "dm40", [
      { name: "src", sizeBytes: 500 * MB },
      { name: "node_modules", sizeBytes: 1024 * MB },
      { name: "models", sizeBytes: 300 * MB },
      { name: "tmp", sizeBytes: 20 * MB },
    ]);
    const audit = await auditOf(stage, spot);
    expect(audit).toEqual({
      checkedAt: stage.clock.now().toISOString(),
      findings: [{ name: "models", sizeBytes: 300 * MB }],
      reason: "",
    });
  }, 60_000);

  it("阈值是构造参数，改成 10 MB：tmp 也出现；代码里的和白名单里的照旧不出现；findings 按体积降序", async () => {
    const local = await stageDeploy(db(), {
      dataDir: join(stage.dataDir, "threshold"),
      projectsRoot: stage.projectsRoot,
      dataMap: { tuning: { auditThresholdBytes: 10 * MB } },
    });
    try {
      const spot = await placed(local, "dm40-low", [
        { name: "src", sizeBytes: 500 * MB },
        { name: "node_modules", sizeBytes: 1024 * MB },
        { name: "models", sizeBytes: 300 * MB },
        { name: "tmp", sizeBytes: 20 * MB },
        { name: "logs", sizeBytes: 10 * MB },
      ]);
      const audit = await auditOf(local, spot);
      // 封顶跟着阈值走：10 MB 的四倍是 40 MB——300 MB 的 models 也只记 40 MB。
      expect(audit.findings).toEqual([
        { name: "models", sizeBytes: 40 * MB },
        { name: "tmp", sizeBytes: 20 * MB },
        { name: "logs", sizeBytes: 10 * MB },
      ]);
      expect(audit.reason).toBe("");
    } finally {
      await local.stop();
    }
  }, 90_000);

  it("5 GB 的目录记的是阈值的四倍（400 MB）；指向大目录的符号链接不出现；量不到的目录不进 findings、reason 说有的目录量不到", async () => {
    const spot = await placed(stage, "dm41", [
      { name: "huge", sizeBytes: 5 * 1024 * MB },
      { name: "mid", sizeBytes: 150 * MB },
      { name: "big-link", symlink: true, sizeBytes: 9 * 1024 * MB },
      { name: "secret-dir", unreadable: true },
      { name: "notes.txt", file: true, sizeBytes: 900 * MB },
    ]);
    const audit = await auditOf(stage, spot);
    expect(audit.findings).toEqual([
      { name: "huge", sizeBytes: 400 * MB },
      { name: "mid", sizeBytes: 150 * MB },
    ]);
    // 2026-12-04 审查 D-02：这一句现在也说「或名字带控制字符」——脚本对那种目录同样回一行 unreadable。
    expect(audit.reason).toBe("有的目录量不到（权限不够，或名字带控制字符）");
  }, 60_000);

  it("审计命令的参数：应用根目录、阈值、封顶（四倍）、白名单、工程编号和发成那个提交顶层的名字（真 git 读的）；清单之间用单元分隔符", async () => {
    const spot = await placed(stage, "dm41-args", [{ name: "models", sizeBytes: 300 * MB }]);
    const call = [...stage.dataFake.calls]
      .reverse()
      .find((entry) => entry.script === "audit" && entry.host === spot.host.host);
    if (call === undefined) throw new Error("数据服务器没有收到审计命令");
    expect(call.args[0]).toBe(APP_ROOT);
    expect(call.args.slice(1, 3)).toEqual(["104857600", "419430400"]);
    expect((call.args[3] ?? "").split(LIST_SEPARATOR)).toEqual([...AUDIT_WHITELIST]);
    expect(call.args[4]).toBe(spot.projectId);
    // 代码里的名字 = 那个提交顶层的全部名字（直接问裸仓；建工程时带的几个文件也在）。
    const committed = (
      await git(
        ["ls-tree", "-z", "--name-only", spot.head],
        join(stage.projectsRoot, `${spot.projectId}.git`),
      )
    )
      .split("\0")
      .filter((name) => name !== "");
    expect(committed).toContain("src");
    expect((call.args[5] ?? "").split(LIST_SEPARATOR)).toEqual(committed);
    expect(call.args).toHaveLength(6);
  }, 60_000);
});

describe("发现给谁看、怎么没的（规格 DM-42、DM-44）", () => {
  it("有发现之后提交一版把 models 挪进数据根目录（声明它）再发成：发布目录顶层没有它了，findings 是空数组", async () => {
    const spot = await placed(stage, "dm42", [
      { name: "models", sizeBytes: 300 * MB },
      { name: "src", sizeBytes: 1 * MB },
    ]);
    expect((await auditOf(stage, spot)).findings).toEqual([
      { name: "models", sizeBytes: 300 * MB },
    ]);
    await stage.pushFiles(spot.projectId, {
      "nexus.data.json": dataDeclaration([
        ["data/app.db", "file"],
        ["files/pdfs", "dir"],
        ["models", "dir", "从发布目录挪进数据根目录"],
      ]),
    });
    stage.dataFake.location(spot.host.host, spot.projectId).top = [
      { name: "src", sizeBytes: 1 * MB },
    ];
    releaseOk(await stage.alice.release(spot.bindingId));
    await stage.settled();
    const location = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(location.audit).toEqual({
      checkedAt: stage.clock.now().toISOString(),
      findings: [],
      reason: "",
    });
    expect(location.paths.map((path) => path.path)).toEqual([
      "data/app.db",
      "files/pdfs",
      "models",
    ]);
    expect(location.declaration.commit).not.toBe(spot.head);
  }, 90_000);

  it("审计命令从没跑成过：reason 有话（说清是哪一支命令）、findings 空、checkedAt 空串——不是「没有发现」", async () => {
    const host = ownHost("dm44-fresh");
    stage.dataFake.script.push({ host: host.host, script: "audit", outcome: "fail" });
    const spot = await deployed(stage, "dm44-fresh", TWO_PATHS, host);
    stage.dataFake.script.pop();
    expect(await auditOf(stage, spot)).toEqual({
      checkedAt: "",
      findings: [],
      reason: "完整性检查没有量成：完整性检查的命令在这台服务器上没有跑成",
    });
    // 测量不受影响：这一处的 paths 照常有。
    expect(
      locationOf(
        projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      ).paths,
    ).toHaveLength(2);
  }, 60_000);

  it("量成过一轮之后再连不上：上一轮的发现留着不清、checkedAt 还是上一轮的、只换 reason；换回好了：发现照旧量、reason 清空、checkedAt 更新", async () => {
    const spot = await placed(stage, "dm44-down", [{ name: "models", sizeBytes: 300 * MB }]);
    const first = await auditOf(stage, spot);
    stage.dataFake.script.push({ host: spot.host.host, script: "audit", outcome: "unreachable" });
    await reaudit(stage);
    const down = await auditOf(stage, spot);
    expect(down).toEqual({
      checkedAt: first.checkedAt,
      findings: first.findings,
      reason: "完整性检查没有量成：连不上这台服务器",
    });
    stage.dataFake.script.pop();
    await reaudit(stage);
    const up = await auditOf(stage, spot);
    expect(up).toEqual({
      checkedAt: stage.clock.now().toISOString(),
      findings: first.findings,
      reason: "",
    });
    expect(up.checkedAt).not.toBe(first.checkedAt);
  }, 90_000);

  it("「当前」不在了：完整性检查没有做——发现和 checkedAt 留着上一轮的；发布目录不在不量成「没有发现」", async () => {
    const spot = await placed(stage, "dm44-nocurrent", [{ name: "models", sizeBytes: 300 * MB }]);
    const first = await auditOf(stage, spot);
    stage.dataFake.location(spot.host.host, spot.projectId).current = false;
    await reaudit(stage);
    expect(await auditOf(stage, spot)).toEqual({
      checkedAt: first.checkedAt,
      findings: first.findings,
      reason: "发布目录不在了，完整性检查没有做",
    });
  }, 60_000);

  it("审计命令回了读不懂的输出（2026-12-04 审查 D-02）：整段读不懂只换 reason、发现和 checkedAt 留着上一轮的，和「没有发现」分得开；一行好的一行横幅：发现照给、reason 说有的结果读不懂；从没量成过就读不懂：checkedAt 空串、findings 空、reason 有话；原文只进日志", async () => {
    const spot = await placed(stage, "dm44-garble", [{ name: "models", sizeBytes: 300 * MB }]);
    const first = await auditOf(stage, spot);
    // 两行登录横幅那样的话：不是空的，一行都读不出。
    const banner = "dz-banner-host: welcome to this server\nLast login: yesterday\n";
    const garbled = {
      host: spot.host.host,
      script: "audit" as const,
      outcome: "ok" as const,
      stdout: banner,
    };
    stage.dataFake.script.push(garbled);
    await reaudit(stage);
    expect(await auditOf(stage, spot)).toEqual({
      checkedAt: first.checkedAt,
      findings: first.findings,
      reason: "完整性检查的命令回了读不懂的结果",
    });
    // 一行好的加一行横幅：发现照这一轮的给，reason 里说有的结果读不懂，checkedAt 更新。
    stage.dataFake.script.pop();
    stage.dataFake.script.push({
      ...garbled,
      stdout: `0\tfinding\tmodels\t${String(300 * MB)}\n${banner}`,
    });
    await reaudit(stage);
    const partial = await auditOf(stage, spot);
    expect(partial.checkedAt).toBe(stage.clock.now().toISOString());
    expect(partial.findings).toEqual(first.findings);
    expect(partial.reason).toContain("有的结果读不懂");
    // 换回好了：reason 清空、发现照旧。
    stage.dataFake.script.pop();
    await reaudit(stage);
    expect(await auditOf(stage, spot)).toEqual({
      checkedAt: stage.clock.now().toISOString(),
      findings: first.findings,
      reason: "",
    });
    // 从没量成过就读不懂：和「真的没有发现」（reason 空串）分得开。
    const host = ownHost("dm44-garble-fresh");
    stage.dataFake.script.push({ host: host.host, script: "audit", outcome: "ok", stdout: banner });
    const fresh = await deployed(stage, "dm44-garble-fresh", TWO_PATHS, host);
    stage.dataFake.script.pop();
    expect(await auditOf(stage, fresh)).toEqual({
      checkedAt: "",
      findings: [],
      reason: "完整性检查的命令回了读不懂的结果",
    });
    // 原文只进日志（带着这一轮的编号），回应里一个字没有。
    const logged = stage.app.log
      .entries()
      .filter((entry) => entry.level === 40)
      .map((entry) => JSON.stringify(entry));
    expect(logged.some((line) => line.includes("dz-banner-host") && line.includes("roundId"))).toBe(
      true,
    );
    expect(JSON.stringify(await readMap(stage, stage.alice, spot.projectId))).not.toContain(
      "dz-banner-host",
    );
  }, 120_000);

  it("发成那个提交的顶层名字读不出来（git 执行器换成失败桩）：这一处的 reason 说清单读不出来、发现留着、不进命令；同一轮里别的服务器照常", async () => {
    const real = createGitRunner();
    const git: GitRunner = {
      async run(args, cwd) {
        // 只让读顶层名字那一条失败；读声明（show）、别的照真跑。
        if (args.includes("ls-tree")) {
          throw new GitError({
            args,
            exitCode: 128,
            stderr: "fatal: dz-repo-internal not a git repository",
            timedOut: false,
            timeoutMs: undefined,
            cause: undefined,
          });
        }
        return real.run(args, cwd);
      },
    };
    const local = await stageDeploy(db(), {
      dataDir: join(stage.dataDir, "names"),
      projectsRoot: stage.projectsRoot,
      git,
    });
    try {
      const spot = await placed(local, "dm44-names", [{ name: "models", sizeBytes: 300 * MB }]);
      const audit = await auditOf(local, spot);
      expect(audit).toEqual({
        checkedAt: "",
        findings: [],
        reason: "这一版的文件清单读不出来，完整性检查没有做",
      });
      expect(
        local.dataFake.calls.filter(
          (call) => call.script === "audit" && call.host === spot.host.host,
        ),
      ).toEqual([]);
      const location = locationOf(
        projectOf(await readMap(local, local.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(location.paths).toHaveLength(2);
      expect(JSON.stringify(location)).not.toContain("dz-repo-internal");
    } finally {
      await local.stop();
    }
  }, 90_000);
});

function releaseOk(reply: Reply): void {
  if (reply.status !== 202) {
    throw new Error(
      `发起没有回 202：${String(reply.status)} ${JSON.stringify(reply.body)}\n${dumpWarnings(stage.app)}`,
    );
  }
}
