import type { DatabaseHandle, Db } from "@nexus/db";
import { platformCaller, type SandboxRow } from "@nexus/sessions";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, createTestDatabase, type TestApp } from "./kit.ts";
import { projectRoots } from "./projects.ts";
import {
  bareMain,
  barePath,
  createHarness,
  credentialCount,
  git,
  newProject,
  sandboxDirOf,
  until,
  type Harness,
  type Project,
} from "./sandboxes.ts";
import { receiptRowsOf, startReceiptBridge, taskAssistants, type ReceiptBridge } from "./queue.ts";
import { entryRows, rawSession, stageSessions, TEST_ASSISTANTS } from "./sessions.ts";

/**
 * 假助手的任务模式（2026-11-29 第 5 片加盖；设计 05「会话模块要加的几样」第 9 条）。
 * FAKE_TASK_MODE=1 时消息里带暗号才照办、不带照旧回声；回执照平台的说明交——真 POST 到 NEXUS_API_BASE
 * 的 /api/v1/receipts，带 NEXUS_SESSION_CREDENTIAL。应用不起监听，所以中间是一座回环桥。
 * 缺省关着：第 4 片的既有用例（环境里没有这个变量）全绿就是「行为逐字不变」的证据，这里另钉一条显式的。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let app: TestApp;
let h: Harness;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  // 桥先起（装配应用要它的地址），应用晚一步就绪：桥转给 target() 的取值，第一次请求进来才取。
  bridge = await startReceiptBridge(() => app.app);
  const root = await roots.fresh();
  app = await stageSessions(database.db, root, {
    // 开任务模式的一个（id 是 task），加一个没开的同款（id 是 fake）当对照。
    assistants: taskAssistants(TEST_ASSISTANTS.filter((one) => one.id === "fake")),
    apiBase: bridge.base,
  });
  h = createHarness(database.db, app, root);
}, 30_000);

afterAll(async () => {
  await app.sessions.service.shutdown();
  await bridge.close();
  await roots.removeAll();
  await database.close();
});

const db = (): Db => database.db;

/** 平台的说明在前、任务说明原样在后（规格 Q-17 的两段）。 */
const PROMPT = "你在任务沙盒里：当前目录是这次任务的工作树，改动提交到当前分支。\n\n";

/** 平台建一个任务沙盒（队列派发的形状），回沙盒行。 */
async function task(p: Project, taskName: string, assistant?: string): Promise<SandboxRow> {
  const result = await app.sessions.service.createSandbox(
    platformCaller(),
    p.projectId,
    { task: taskName, ...(assistant === undefined ? {} : { assistant }) },
    undefined,
  );
  if (result.kind !== "created") throw new Error(`平台建沙盒没有成：${result.kind}`);
  await until(database.db, "沙盒会话 running", async () => {
    return (await rawSession(database.db, result.view.row.sessionId))?.status === "running";
  });
  return result.view.row;
}

async function send(row: SandboxRow, text: string): Promise<void> {
  const sent = await app.sessions.service.sendMessage(
    platformCaller(),
    row.projectId,
    row.sessionId,
    { text: PROMPT + text },
    undefined,
  );
  expect(sent.kind).toBe("ok");
}

async function waitReceipts(sessionId: string, count: number): Promise<void> {
  await until(
    database.db,
    `回执到 ${String(count)} 份`,
    async () => (await receiptRowsOf(database.db, sessionId)).length >= count,
    30_000,
  );
}

/** 任务分支领先默认分支几个提交。 */
async function aheadOf(p: Project, taskName: string): Promise<number> {
  const stdout = await git(
    ["rev-list", "--count", `refs/heads/main..refs/heads/nexus-task/${taskName}`],
    barePath(h, p.projectId),
  );
  return Number(stdout.trim());
}

/** 代理说过的话（assistant 条目），按先后。 */
async function agentTexts(sessionId: string): Promise<string[]> {
  return (await entryRows(database.db, sessionId))
    .filter((entry) => entry.kind === "assistant")
    .map((entry) => entry.text);
}

async function waitTurnEnds(row: SandboxRow): Promise<void> {
  await until(database.db, "本轮结束", async () => {
    return (await app.sessions.service.sandboxSnapshot(row.id))?.session?.working === false;
  });
}

/** 一个会话的回执各是给谁的、带不带全文（receiptRowsOf 的小抄不选 text 这一列）。 */
async function receiptTextsOf(
  sessionId: string,
): Promise<Array<{ audience: string; text: string | null }>> {
  const rows = await database.db.execute(
    sql`select audience, text from receipts where session_id = ${sessionId} order by seq`,
  );
  return rows.rows as unknown as Array<{ audience: string; text: string | null }>;
}

/** 这个工程的人读某一栏（A-81：两个受众各读各的）。 */
async function inboxOf(
  projectId: string,
  cookie: string,
  audience: "user" | "platform",
): Promise<unknown[]> {
  const reply = await call(
    app.app,
    `/api/v1/receipts?audience=${audience}&projectId=${projectId}`,
    { cookie },
  );
  expect(reply.status).toBe(200);
  return (reply.body as { receipts: unknown[] }).receipts;
}

describe("任务模式：带暗号才照办", () => {
  it("FAKE_COMMIT：在工作目录里写一个文件并提交一次，交 done 回执；回执是它自己照说明交到桥上的", async () => {
    const p = await newProject(h, "task");
    const row = await task(p, "tk-commit");
    const hitsBefore = bridge.hits;
    await send(row, "FAKE_COMMIT 修一下登录页");
    await waitReceipts(row.sessionId, 1);
    const [receipt] = await receiptRowsOf(db(), row.sessionId);
    expect(receipt).toMatchObject({
      session_id: row.sessionId,
      sandbox_id: row.id,
      audience: "user",
      status: "done",
      asks: [],
    });
    expect(receipt?.report).toBe("已提交 fake-commit-1.txt。任务做完。");
    // 提交了一笔：分支领先一个提交，工作树干净，身份是它自己显式给的；默认分支一字未动。
    expect(await aheadOf(p, "tk-commit")).toBe(1);
    expect(await git(["status", "--porcelain"], sandboxDirOf(h, p.projectId, "tk-commit"))).toBe(
      "",
    );
    expect(
      (
        await git(
          ["log", "-1", "--format=%an <%ae>", `refs/heads/nexus-task/tk-commit`],
          barePath(h, p.projectId),
        )
      ).trim(),
    ).toBe("fake-assistant <fake-assistant@localhost>");
    expect(await bareMain(h, p.projectId)).toBe(row.baseCommit);
    // 轨迹：用户条目是平台发的那句（含暗号）；代理的话是它的报告，不是原话的回声。
    // 它的话走 stdout、回执走 HTTP，是两条路：等话落了轨迹再比，不赌谁先到。
    await until(
      database.db,
      "代理的报告落到轨迹",
      async () => (await agentTexts(row.sessionId)).length >= 1,
    );
    expect(await agentTexts(row.sessionId)).toEqual([receipt?.report]);
    // 一轮结束才交回执：此刻不在处理中。
    await waitTurnEnds(row);
    // 回执是代理进程自己交的：桥多接过一次。
    expect(bridge.hits).toBe(hitsBefore + 1);
  }, 60_000);

  it("FAKE_BLOCKED：交 blocked 回执，不带 ask；分支上没有提交", async () => {
    const p = await newProject(h, "task-blocked");
    const row = await task(p, "tk-blocked");
    await send(row, "FAKE_BLOCKED 要不要动数据库");
    await waitReceipts(row.sessionId, 1);
    const [receipt] = await receiptRowsOf(db(), row.sessionId);
    expect(receipt).toMatchObject({ status: "blocked", asks: [], report: "受阻，需要人裁决。" });
    expect(await aheadOf(p, "tk-blocked")).toBe(0);
    await waitTurnEnds(row);
  }, 60_000);

  it("FAKE_BLOCKED 加 FAKE_ASK：blocked 回执里多一个要人裁决的 ask（标题、不少于两个选项、键）", async () => {
    const p = await newProject(h, "task-ask");
    const row = await task(p, "tk-ask");
    await send(row, "FAKE_BLOCKED FAKE_ASK 表结构有两种改法");
    await waitReceipts(row.sessionId, 1);
    const [receipt] = await receiptRowsOf(db(), row.sessionId);
    expect(receipt).toMatchObject({ status: "blocked" });
    expect(receipt?.asks).toEqual([
      { key: "next", title: "下一步怎么走", options: ["按原计划继续", "换个思路重来"] },
    ]);
  }, 60_000);

  it("FAKE_FAILED：交 failed 回执；分支上没有提交", async () => {
    const p = await newProject(h, "task-failed");
    const row = await task(p, "tk-failed");
    await send(row, "FAKE_FAILED 这个活干不了");
    await waitReceipts(row.sessionId, 1);
    expect((await receiptRowsOf(db(), row.sessionId))[0]).toMatchObject({
      status: "failed",
      asks: [],
      report: "任务失败。",
    });
    expect(await aheadOf(p, "tk-failed")).toBe(0);
  }, 60_000);

  it("FAKE_COMMIT 加 FAKE_FAILED：先提交一次，再交 failed（规格 Q-26「提交一次并交 failed」的形状）", async () => {
    const p = await newProject(h, "task-both");
    const row = await task(p, "tk-both");
    await send(row, "FAKE_COMMIT FAKE_FAILED 提交了但没做成");
    await waitReceipts(row.sessionId, 1);
    const [receipt] = await receiptRowsOf(db(), row.sessionId);
    expect(receipt).toMatchObject({
      status: "failed",
      report: "已提交 fake-commit-1.txt。任务失败。",
    });
    expect(await aheadOf(p, "tk-both")).toBe(1);
  }, 60_000);

  it("同一个工程里上一条提交任务合入之后，再带 FAKE_COMMIT：文件同名同内容，没东西可提交就交一个空提交，仍是 done，合入走得通（移交项 3）", async () => {
    const p = await newProject(h, "task-again");
    const bare = barePath(h, p.projectId);
    const rev = async (what: string): Promise<string> =>
      (await git(["rev-parse", what], bare)).trim();
    // 第一条：提交 fake-commit-1.txt，合入——默认分支上从此有这个文件。
    const first = await task(p, "tk-again-1");
    await send(first, "FAKE_COMMIT 第一次");
    await waitReceipts(first.sessionId, 1);
    await waitTurnEnds(first);
    expect(
      (await app.sessions.service.mergeSandbox(platformCaller(), p.projectId, first.id, undefined))
        .kind,
    ).toBe("ok");
    const mainAfterFirst = await rev("refs/heads/main");

    // 第二条：从新的默认分支切出，假助手再写一遍 fake-commit-1.txt——同名同内容，git 没东西可提交。
    const second = await task(p, "tk-again-2");
    await send(second, "FAKE_COMMIT 第二次");
    await waitReceipts(second.sessionId, 1);
    const [receipt] = await receiptRowsOf(db(), second.sessionId);
    expect(receipt, "没东西可提交不是失败：退一步交空提交，回执照旧").toMatchObject({
      status: "done",
      asks: [],
      report: "已提交 fake-commit-1.txt。任务做完。",
    });
    // 分支上有提交：只比主线多一个空提交（树和主线的一模一样），工作树干净。
    const tip = await rev("refs/heads/nexus-task/tk-again-2");
    expect(await aheadOf(p, "tk-again-2")).toBe(1);
    expect(await rev(`${tip}^{tree}`)).toBe(await rev(`${mainAfterFirst}^{tree}`));
    expect(await git(["status", "--porcelain"], sandboxDirOf(h, p.projectId, "tk-again-2"))).toBe(
      "",
    );
    await waitTurnEnds(second);

    // 合入走得通（合入协议 merge.ts 没改）：前置检查数的提交里有它，临时树里 --no-ff 合出一条合并提交，
    // 它的第二父就是任务分支的那个空提交（别在标题里找：本机是 Windows、CI 是 Linux，见 AGENTS.md）。
    expect(
      (await app.sessions.service.mergeSandbox(platformCaller(), p.projectId, second.id, undefined))
        .kind,
    ).toBe("ok");
    const parents = (await git(["log", "-1", "--format=%P", "refs/heads/main"], bare))
      .trim()
      .split(" ");
    expect(parents).toEqual([mainAfterFirst, tip]);
  }, 120_000);

  // 2026-12-04 T-0097 只增的两个暗号（规格 A-81、A-82、A-90 的走查要「只交 platform」「点开看全文」）：
  // 带了才有那两个键；上面的既有用例一条没改，就是「不带时回执的形状一字不变」的证据。
  it("FAKE_PLATFORM 加 FAKE_BLOCKED、FAKE_ASK：交的是给平台的那一份（audience 是 platform）、受阻、带一个 ask；「完工报告」那一栏读不到它", async () => {
    const p = await newProject(h, "task-platform");
    const row = await task(p, "tk-platform");
    await send(row, "FAKE_BLOCKED FAKE_ASK FAKE_PLATFORM 只交给平台");
    await waitReceipts(row.sessionId, 1);
    expect((await receiptRowsOf(db(), row.sessionId))[0]).toMatchObject({
      audience: "platform",
      status: "blocked",
      asks: [{ key: "next", title: "下一步怎么走", options: ["按原计划继续", "换个思路重来"] }],
    });
    expect(await inboxOf(p.projectId, p.cookie, "user")).toEqual([]);
    expect(await inboxOf(p.projectId, p.cookie, "platform")).toHaveLength(1);
    await waitTurnEnds(row);
  }, 60_000);

  it("FAKE_TEXT：回执带一段固定的全文；不带这两个暗号的回执照旧——没有全文、受众是 user", async () => {
    const p = await newProject(h, "task-text");
    const row = await task(p, "tk-text");
    await send(row, "FAKE_BLOCKED FAKE_TEXT 附全文");
    await waitReceipts(row.sessionId, 1);
    expect(await receiptTextsOf(row.sessionId)).toEqual([
      {
        audience: "user",
        text: "假助手附的一段全文：任务里改了哪两个文件、跑过什么、还有什么没做，都写在这一段里。",
      },
    ]);
    await waitTurnEnds(row);
    const plain = await task(p, "tk-text-plain");
    await send(plain, "FAKE_ASK 不带新暗号");
    await waitReceipts(plain.sessionId, 1);
    expect(await receiptTextsOf(plain.sessionId)).toEqual([{ audience: "user", text: null }]);
    await waitTurnEnds(plain);
  }, 60_000);
});

describe("任务模式：不带暗号照旧回声，缺省不开", () => {
  it("开着任务模式、消息里没有暗号：照旧回声，一份回执都不交", async () => {
    const p = await newProject(h, "task-plain");
    const row = await task(p, "tk-plain");
    const hitsBefore = bridge.hits;
    await send(row, "随便聊一句");
    await until(
      database.db,
      "回声落到轨迹",
      async () => (await agentTexts(row.sessionId)).length === 1,
    );
    expect(await agentTexts(row.sessionId)).toEqual([`${PROMPT}随便聊一句`]);
    await waitTurnEnds(row);
    expect(await receiptRowsOf(db(), row.sessionId)).toEqual([]);
    expect(bridge.hits).toBe(hitsBefore);
  }, 60_000);

  it("FAKE_TASK_MODE 没开：带暗号的消息也只是回声（第 4 片的测试环境就是这样）", async () => {
    const p = await newProject(h, "task-off");
    const row = await task(p, "tk-off", "fake");
    const hitsBefore = bridge.hits;
    await send(row, "FAKE_FAILED 假装失败");
    await until(
      database.db,
      "回声落到轨迹",
      async () => (await agentTexts(row.sessionId)).length === 1,
    );
    expect(await agentTexts(row.sessionId)).toEqual([`${PROMPT}FAKE_FAILED 假装失败`]);
    await waitTurnEnds(row);
    expect(await receiptRowsOf(db(), row.sessionId)).toEqual([]);
    expect(bridge.hits).toBe(hitsBefore);
    // 没有提交，进程也还好好地在。
    expect(await aheadOf(p, "tk-off")).toBe(0);
    expect(await credentialCount(database.db, row.sessionId)).toBe(1);
  }, 60_000);
});
