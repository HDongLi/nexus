import type { GitRunner } from "@nexus/projects";
import { createGitRunner } from "@nexus/projects";
import type { DatabaseHandle, Db } from "@nexus/db";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bareMain,
  commitIn,
  createHarness,
  createSandbox,
  discardSandbox,
  git,
  mergeSandbox,
  newProject,
  sandboxDirOf,
  sandboxOf,
  TEST_IDENTITY,
} from "./testing/sandboxes.ts";
import { TEST_ASSISTANTS } from "./testing/sessions.ts";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import {
  allEvents,
  bindingIdOf,
  bindingRow,
  deployEvents,
  releaseIdOf,
  releaseRowsOf,
} from "./testing/deploy-tables.ts";
import { BUILD, fresh, mark, ownHost, ready, sawCommand } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 自动发布（规格 RL-53、RL-54）：得知默认分支前移的两条路（探测顺带看 ahead、合入那一刻的回调）进同一个检查；
 * 同一个提交至多自动发一次；被部署声明拦下的发 deploy.auto.blocked。不装钩子、没有接口入口。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db, { assistants: TEST_ASSISTANTS });
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

/** 一轮一轮地拨（每轮 60 秒）。 */
async function rounds(count: number): Promise<void> {
  for (let round = 0; round < count; round += 1) await stage.advance(60_000);
}

type Entry = Parameters<typeof stage.fake.script.push>[0];

/** 撤掉一条编排（没推过就不动）。 */
const withdraw = (entry: Entry): void => {
  const index = stage.fake.script.indexOf(entry);
  if (index >= 0) stage.fake.script.splice(index, 1);
};

/** 推一条编排，用完一定撤掉（用例中途撤过也不重复撤）。 */
async function withScript<T>(entry: Entry, run: () => Promise<T>): Promise<T> {
  stage.fake.script.push(entry);
  try {
    return await run();
  } finally {
    withdraw(entry);
  }
}

/** 在默认分支上叠一个提交，推到另一个分支（main 不动）；回新提交的编号。 */
async function commitOnBranch(
  app: DeployStage,
  projectId: string,
  branch: string,
  files: Record<string, string>,
): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), "nexus-deploy-branch-"));
  try {
    await git(["clone", "-q", join(app.projectsRoot, `${projectId}.git`), "."], tmp);
    for (const [name, content] of Object.entries(files)) {
      const target = join(tmp, name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    }
    await git([...TEST_IDENTITY, "add", "-A"], tmp);
    await git([...TEST_IDENTITY, "commit", "-q", "-m", "测试推进默认分支"], tmp);
    await git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], tmp);
    return (await git(["rev-parse", "HEAD"], tmp)).trim();
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 把默认分支快进到给定的提交（它得在 main 之上）。 */
async function fastForwardMain(app: DeployStage, projectId: string, commit: string): Promise<void> {
  const tmp = await mkdtemp(join(tmpdir(), "nexus-deploy-branch-"));
  try {
    await git(["clone", "-q", join(app.projectsRoot, `${projectId}.git`), "."], tmp);
    await git(["fetch", "-q", "origin"], tmp);
    await git(["push", "-q", "origin", `${commit}:refs/heads/main`], tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

describe("探测顺带看 ahead（规格 RL-53）", () => {
  it("默认分支前移：拨一轮就出现一条自动的发布并发成（trigger 是 auto、发起人空）；事件不带 actorId、没有请求号；裸仓的 hooks 目录仍只有 git 自带的样例（规格 RL-54）", async () => {
    const { projectId, serverId, bindingId } = await ready(stage, "auto-go");
    expect((await stage.chief.autoRelease(bindingId, true)).status).toBe(200);
    const next = await stage.pushFiles(projectId, { "README.md": "# 自动发\n" });
    await stage.advance(60_000);

    const rows = await releaseRowsOf(db(), projectId);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({
      trigger: "auto",
      created_by_id: null,
      status: "succeeded",
      commit: next,
      binding_id: bindingId,
    });
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      deployed_commit: next,
      ahead: false,
      auto_commit: next,
    });
    const started = await deployEvents(db(), "deploy.release.started", row?.id);
    expect(started[0]?.payload).toEqual({
      releaseId: row?.id,
      projectId,
      serverId,
      bindingId,
      commit: next,
      trigger: "auto",
    });
    expect(started[0]?.trace_id).toBeNull();
    const succeeded = await deployEvents(db(), "deploy.release.succeeded", row?.id);
    expect(Object.keys(succeeded[0]?.payload ?? {}).sort()).toEqual([
      "commit",
      "durationMs",
      "projectId",
      "releaseId",
      "serverId",
      "trigger",
    ]);

    const hooks = await readdir(join(stage.projectsRoot, `${projectId}.git`, "hooks"));
    expect(hooks.length).toBeGreaterThan(0);
    for (const name of hooks) expect(name.endsWith(".sample"), name).toBe(true);
  }, 30_000);

  it("自动发失败了：同一个提交不再自动重试（再拨三轮仍是一条）；再推进一个提交：又发一条；人点一下照常能发", async () => {
    const { projectId, bindingId, host } = await ready(
      stage,
      "auto-fail",
      declaration({ build: BUILD }),
    );
    expect((await stage.chief.autoRelease(bindingId, true)).status).toBe(200);
    await withScript(
      { host: host.host, step: "step", commandIncludes: BUILD, outcome: "fail" },
      async () => {
        const second = await stage.pushFiles(projectId, { "README.md": "# 第二版\n" });
        await stage.advance(60_000);
        let rows = await releaseRowsOf(db(), projectId);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          trigger: "auto",
          status: "failed",
          step: "build",
          commit: second,
        });
        await rounds(3);
        expect(await releaseRowsOf(db(), projectId)).toHaveLength(1);

        const third = await stage.pushFiles(projectId, { "README.md": "# 第三版\n" });
        await stage.advance(60_000);
        rows = await releaseRowsOf(db(), projectId);
        expect(rows).toHaveLength(2);
        expect(rows.some((row) => row.commit === third && row.trigger === "auto")).toBe(true);
        await rounds(2);
        expect(await releaseRowsOf(db(), projectId)).toHaveLength(2);
        expect((await bindingRow(db(), bindingId))?.deployed_commit).toBe("");
      },
    );
    releaseIdOf(await stage.alice.release(bindingId));
    await stage.settled();
    expect((await bindingRow(db(), bindingId))?.deployed_commit).toBe(
      await stage.headOf(projectId),
    );
  }, 60_000);

  it("没开自动发布的绑定：默认分支前移后拨十分钟，记录数不变、只是亮待发布；停用的绑定：不发", async () => {
    const off = await ready(stage, "auto-closed");
    await stage.pushFiles(off.projectId, { "README.md": "# 没开\n" });
    await rounds(10);
    expect(await releaseRowsOf(db(), off.projectId)).toHaveLength(0);
    expect(await bindingRow(db(), off.bindingId)).toMatchObject({
      ahead: true,
      deployed_commit: "",
    });

    const paused = await ready(stage, "auto-paused");
    expect((await stage.chief.autoRelease(paused.bindingId, true)).status).toBe(200);
    expect((await stage.chief.disable(paused.bindingId)).status).toBe(200);
    await stage.pushFiles(paused.projectId, { "README.md": "# 停用\n" });
    await rounds(2);
    expect(await releaseRowsOf(db(), paused.projectId)).toHaveLength(0);
  }, 60_000);

  it("同工程的另一条绑定上在途：这一轮不落记录、不发事件；在途收场后的下一轮才发起", async () => {
    const { alice, chief } = stage;
    const first = await ready(stage, "auto-busy", declaration({ build: BUILD }));
    const other = await chief.server(fresh("auto-busy-srv-2"), { connection: ownHost("busy") });
    const second = bindingIdOf(await chief.bind(first.projectId, other));
    expect((await chief.autoRelease(second, true)).status).toBe(200);
    await stage.pushFiles(first.projectId, { "README.md": "# 两条都落后了\n" });
    const entry = {
      host: first.host.host,
      step: "step" as const,
      commandIncludes: BUILD,
      outcome: "hang" as const,
    };
    await withScript(entry, async () => {
      const at = mark(stage);
      const id = releaseIdOf(await alice.release(first.bindingId));
      await waitFor("构建那一条命令", () => sawCommand(stage, BUILD, at));
      const eventsBefore = await allEvents(db());
      // 那条发布挂在构建上、被闸着：拨表会等在途的发布收场，等不到。不拨，直接连跑一轮探测。
      await stage.app.deploy.prober.runRound();
      expect((await releaseRowsOf(db(), first.projectId)).map((row) => row.id)).toEqual([id]);
      expect(await allEvents(db())).toBe(eventsBefore);
      withdraw(entry);
      stage.fake.releaseHanging();
      await stage.settled();
    });
    await stage.advance(60_000);
    const rows = await releaseRowsOf(db(), first.projectId);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.binding_id === second)).toMatchObject({
      trigger: "auto",
      status: "succeeded",
    });
  }, 60_000);

  it("声明缺失且开着自动发布：一条 deploy.auto.blocked（带提交和原因），拨十分钟仍只这一条、记录数不变；把声明补回来，下一个提交照发", async () => {
    const { projectId, serverId, bindingId } = await ready(stage, "auto-blocked");
    expect((await stage.chief.autoRelease(bindingId, true)).status).toBe(200);
    const removed = await stage.pushFiles(projectId, { "README.md": "# 没有声明了\n" }, [
      "nexus.deploy.json",
    ]);
    await stage.advance(60_000);
    const blocked = await deployEvents(db(), "deploy.auto.blocked", bindingId);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({
      source: "deploy",
      subject: bindingId,
      trace_id: null,
      payload: {
        bindingId,
        projectId,
        serverId,
        commit: removed,
        reasons: ["declaration_missing"],
      },
    });
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      auto_blocked_commit: removed,
      ahead: true,
    });
    await rounds(10);
    expect(await deployEvents(db(), "deploy.auto.blocked", bindingId)).toHaveLength(1);
    expect(await releaseRowsOf(db(), projectId)).toHaveLength(0);

    const fixed = await stage.pushFiles(projectId, { "nexus.deploy.json": declaration() });
    await stage.advance(60_000);
    expect(await releaseRowsOf(db(), projectId)).toMatchObject([
      { trigger: "auto", commit: fixed, status: "succeeded" },
    ]);
  }, 60_000);

  it("声明不合形：也是 blocked，原因是不合形；同一个提交只发一次", async () => {
    const { projectId, bindingId } = await ready(stage, "auto-invalid");
    expect((await stage.chief.autoRelease(bindingId, true)).status).toBe(200);
    const broken = await stage.pushFiles(projectId, {
      "nexus.deploy.json": "# 这不是 JSON\n",
    });
    await rounds(3);
    const blocked = await deployEvents(db(), "deploy.auto.blocked", bindingId);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.payload).toMatchObject({ commit: broken, reasons: ["declaration_invalid"] });
  }, 60_000);

  it("这一轮读头和预检再读之间默认分支前移（审查 D-06）：只发一条 deploy.auto.blocked，说的是预检实际读到的那个提交，不是早先读的头；记录不多", async () => {
    // 会换话的 git 执行器：只对这个工程的「读最新提交」（log -1）生效，第 n 次换成 plan 里指的提交，没指的照真跑。
    const real = createGitRunner();
    const plan = new Map<number, string>();
    let reads = 0;
    let repoPath = "";
    const swapping: GitRunner = {
      async run(args, cwd) {
        if (args[1] === repoPath && args.includes("log") && args.includes("-1")) {
          const substitute = plan.get(reads);
          reads += 1;
          if (substitute !== undefined) return real.run([...args.slice(0, -1), substitute], cwd);
        }
        return real.run(args, cwd);
      },
    };
    const local = await stageDeploy(db(), {
      git: swapping,
      dataDir: join(stage.dataDir, "auto-d06"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const { projectId, serverId, bindingId, head } = await ready(local, "auto-d06");
      repoPath = join(local.projectsRoot, `${projectId}.git`);
      // 默认分支上叠一个声明不合形的提交，先放在别的分支上（第一轮之后才推上 main）。
      const bad = await commitOnBranch(local, projectId, "bad-declaration", {
        "nexus.deploy.json": "# 这不是 JSON\n",
      });
      expect((await local.chief.autoRelease(bindingId, true)).status).toBe(200);

      // 第一轮：探测读头读到 head，预检再读读到 bad——被拦的是 bad。用头的话事件会点错提交。
      plan.set(1, bad);
      await local.advance(60_000);
      let blocked = await deployEvents(db(), "deploy.auto.blocked", bindingId);
      expect(blocked).toHaveLength(1);
      expect(blocked[0]?.payload).toMatchObject({
        projectId,
        serverId,
        commit: bad,
        reasons: ["declaration_invalid"],
      });
      expect(await bindingRow(db(), bindingId)).toMatchObject({
        auto_blocked_commit: bad,
        deployed_commit: "",
      });

      // bad 推上默认分支再拨一轮：头也是 bad 了。同一个提交不再发第二条（用头记判重键的话这里是第二条）。
      await fastForwardMain(local, projectId, bad);
      await local.advance(60_000);
      blocked = await deployEvents(db(), "deploy.auto.blocked", bindingId);
      expect(blocked).toHaveLength(1);
      expect(blocked[0]?.payload).toMatchObject({ commit: bad });
      expect(await releaseRowsOf(db(), projectId)).toHaveLength(0);
      expect(head).not.toBe(bad);
    } finally {
      await local.stop();
    }
  }, 60_000);
});

describe("合入那一刻就走（规格 RL-53 的快路，组合根接线）", () => {
  it("真合入一次：合入返回后发布已经在跑，不用等下一轮探测；发的是合并提交", async () => {
    const h = createHarness(db(), stage.app, stage.projectsRoot);
    const p = await newProject(h, "auto-merge");
    const serverId = await stage.chief.server(fresh("auto-merge-srv"), {
      connection: ownHost("merge"),
    });
    const bindingId = bindingIdOf(await stage.chief.bind(p.projectId, serverId));
    expect((await stage.chief.autoRelease(bindingId, true)).status).toBe(200);
    const task = "auto-merge-task";
    const sandbox = sandboxOf(await createSandbox(h, p, task));
    await writeFile(
      join(sandboxDirOf(h, p.projectId, task), "nexus.deploy.json"),
      declaration(),
      "utf8",
    );
    await commitIn(sandboxDirOf(h, p.projectId, task), "feat: 带上部署声明");
    const reply = await mergeSandbox(h, p, sandbox.id);
    expect(reply.status).toBe(200);
    const mergeCommit = sandboxOf(reply).mergeCommit;
    await stage.settled();
    expect(await releaseRowsOf(db(), p.projectId)).toMatchObject([
      { trigger: "auto", created_by_id: null, commit: mergeCommit, status: "succeeded" },
    ]);
    expect(await bareMain(h, p.projectId)).toBe(mergeCommit);
    expect((await discardSandbox(h, p, sandbox.id)).status).toBeLessThan(300);
  }, 90_000);
});
