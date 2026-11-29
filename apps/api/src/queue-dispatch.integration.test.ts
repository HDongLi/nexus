import type { DatabaseHandle, Db } from "@nexus/db";
import { PLATFORM_PROMPT } from "@nexus/queue";
import { createGitRunner } from "@nexus/projects";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activeSandboxes,
  dispatchTask,
  outputHeldLauncher,
  receiptCount,
  receiptFrom,
  sandboxList,
  snapshot,
  viewOf,
  waitAgentEntryAfter,
  waitReceipts,
  waitTaskRunning,
  waitTurnEnds,
  WAITING_FOR_READY,
} from "./testing/queue-dispatch.ts";
import { failingForSandboxGit } from "./testing/sandboxes.ts";
import {
  act,
  enqueue,
  enqueuedId,
  QUEUE,
  queueEvents,
  stageQueue,
  statusOf,
  taskRow,
  taskRowsOf,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { call, createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { credentialOf, startReceiptBridge, type ReceiptBridge } from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import { leaksPath } from "./testing/projects.ts";
import { bareMain, mutableGit, newProject, type Project } from "./testing/sandboxes.ts";
import { capturingLauncher, countingGit, entryRows } from "./testing/sessions.ts";

/**
 * 派发（规格 Q-15 到 Q-19、Q-31、Q-46；Q-06 的「建沙盒的 git 失败」那一景）：一个工程同时只跑一条、
 * 派哪一条、派发做了什么、沙盒归谁、等人让位、一拍只读库。配额满与派不成在 queue-dispatch-failures.integration.test.ts。
 * 假助手开着任务模式，回执照平台的说明经回环桥交；派发拍内的「等就绪」走真时间（调小了）。
 * 派发跨拍（规格 Q-20）：拍内没等到代理就绪的任务留在排队，之后各拍才置在跑——「跑了一拍」之后要断言在跑的，
 * 一律先走 waitTaskRunning（2026-11-30，T-0040；持续集成 #34 红在把「跑了一拍」当成「在跑」）。
 * 「一拍只读库」排第一个：它要一个除了自己没有在途任务的库。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let stage: QueueStage;
let captured: Array<NodeJS.ProcessEnv>;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  bridge = await startReceiptBridge(() => stage.app.app);
  captured = [];
  stage = await stageQueue(database.db, await roots.fresh(), {
    apiBase: bridge.base,
    sessions: { launcher: capturingLauncher(captured) },
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await bridge.close();
  await roots.removeAll();
  await database.close();
});

describe("一拍只读库（Q-46）", () => {
  it("空队列跑一拍、有在跑没回执的任务跑一拍：git 执行器和进程启动器的调用数都是 0", async () => {
    const swaps = mutableGit();
    // 这台应用的 git 换成转发件：之后换成会数的桩、量完换回真 git。
    const probe = await stageQueue(database.db, await roots.fresh(), {
      apiBase: bridge.base,
      git: swaps.runner,
      sessions: { launcher: capturingLauncher(captured) },
    });
    const gitCalls: string[][] = [];
    const real = createGitRunner();
    try {
      const empty = await newProject(probe.h, "q46empty");
      swaps.set(countingGit(gitCalls));
      const launchesBefore = captured.length;
      await probe.tick();
      expect(gitCalls, dumpWarnings(probe.app)).toEqual([]);
      expect(captured.length).toBe(launchesBefore);
      swaps.set(real);
      const running = await dispatchTask(probe, empty, "随便回一句就行");
      await waitTurnEnds(probe, running.sandboxId);
      swaps.set(countingGit(gitCalls));
      const launches = captured.length;
      await probe.tick();
      expect(gitCalls, dumpWarnings(probe.app)).toEqual([]);
      expect(captured.length).toBe(launches);
      expect(await statusOf(database.db, running.taskId)).toBe("running");
    } finally {
      swaps.set(real);
      await probe.stop();
    }
  }, 90_000);
});

describe("建沙盒的 git 失败（Q-06）", () => {
  it("任务回排队，reason 是一句人话：不带桩话、不带路径；日志里的报错行带着任务编号", async () => {
    const root = await roots.fresh();
    const broken = await stageQueue(database.db, root, {
      git: failingForSandboxGit("nexus-task/", join(root, ".never"), createGitRunner()),
    });
    try {
      const p = await newProject(broken.h, "q06git");
      const taskId = enqueuedId(
        await enqueue(broken.app.app, p.cookie, p.projectId, { text: "建不出沙盒的活" }),
      );
      await broken.fire();
      const reply = await call(broken.app.app, QUEUE.task(p.projectId, taskId), {
        cookie: p.cookie,
      });
      expect(reply.status).toBe(200);
      const task = (reply.body as { task: { status: string; reason: string } }).task;
      expect(task.status).toBe("queued");
      expect(task.reason).toBe("没有派成（第 1 次）：沙盒没有建起来");
      expect(task.reason).not.toMatch(/桩|git /);
      expect(leaksPath(JSON.stringify(reply.body), root)).toBe(false);
      // 底层原因在日志里，连同任务编号；任务没有被置失败，也没有建出沙盒。
      const line = broken.app.log
        .entries()
        .find((entry) => entry.taskId === taskId && entry.err !== undefined);
      expect(line, dumpWarnings(broken.app)).toBeDefined();
      const err = line?.err as { message?: string } | undefined;
      expect(err?.message).toContain("桩");
      expect(await activeSandboxes(database.db, p.projectId)).toBe(0);
      expect(await queueEvents(database.db, "queue.task.failed", taskId)).toEqual([]);
    } finally {
      await broken.stop();
    }
  }, 60_000);
});

describe("派发做了什么（Q-17、Q-18、Q-19）", () => {
  it("发给代理的话开头是平台的说明、后面与库里的任务说明逐字相等；发送人是入队的账号；主会话零接触；默认分支一个字节没动；沙盒归平台", async () => {
    const p = await newProject(stage.h, "q17");
    const head = await bareMain(stage.h, p.projectId);
    const hitsBefore = bridge.hits;
    const text = "修一下登录页的错位 FAKE_ASK";
    const { taskId, row, sandboxId, sessionId } = await dispatchTask(stage, p, text);
    // 轨迹里这一条：用户条目，正文是两段拼成的，发送人是入队的账号。
    const user = (await entryRows(db(), sessionId)).find((entry) => entry.kind === "user");
    expect(user?.text).toBe(`${PLATFORM_PROMPT}\n\n${text}`);
    expect(user?.sender_id).toBe(row.created_by_id);
    // 说明里没有凭据的值、没有服务器路径，含「不推送」（Q-18）。
    const credential = credentialOf(captured, sessionId);
    expect(credential).toBeDefined();
    expect(user?.text).not.toContain(credential ?? "no-credential");
    expect(leaksPath(user?.text ?? "", stage.h.root)).toBe(false);
    expect(user?.text).toContain("不推送");
    // 主会话零接触：这个工程只有沙盒会话。
    const kinds = await db().execute(
      sql`select kind from sessions where project_id = ${p.projectId}`,
    );
    expect((kinds.rows as Array<{ kind: string }>).map((item) => item.kind)).toEqual(["sandbox"]);
    // 任务在跑、记下了沙盒编号和派发时刻；沙盒清单里对得上：创建人是空，任务名带 task- 前缀。
    expect(row).toMatchObject({ status: "running", attempt: 1, reason: "" });
    expect(row.dispatched_at).not.toBeNull();
    const mine = await viewOf(stage, p, sandboxId);
    expect(mine.createdById).toBeNull();
    expect(mine.task.startsWith("task-")).toBe(true);
    expect(await bareMain(stage.h, p.projectId)).toBe(head);
    const [dispatched] = await queueEvents(db(), "queue.task.dispatched", taskId);
    expect(dispatched?.payload).toEqual({ taskId, projectId: p.projectId, sandboxId, attempt: 1 });
    expect(dispatched?.trace_id).toBeNull();
    // 假助手照说明用它环境里的地址和凭据交回执：回环桥接过它，回执落了库（201 才会落）。
    await waitReceipts(stage, sessionId, 1);
    expect(await receiptCount(db(), sessionId)).toBe(1);
    expect(bridge.hits).toBeGreaterThan(hitsBefore);
  }, 90_000);

  it("平台自己入的队（没有账号）：发送人是空，沙盒的创建人是空，任务名带 task- 前缀（Q-19）", async () => {
    const p = await newProject(stage.h, "q19");
    const created = await stage.app.queue.service.enqueueInternal({
      projectId: p.projectId,
      text: "平台自己的活",
      priority: "low",
      source: "events",
    });
    if (created.kind !== "created") throw new Error(`平台内入队没有成：${created.kind}`);
    await stage.fire();
    // 拍内没等到代理就绪的任务还在排队（派发跨拍，规格 Q-20）：等到在跑再断言。
    const row = await waitTaskRunning(stage, created.task.id);
    expect(row.status, dumpWarnings(stage.app)).toBe("running");
    expect(row.created_by_id).toBeNull();
    const mine = (await sandboxList(stage, p)).find((sandbox) => sandbox.id === row.sandbox_id);
    expect(mine?.createdById).toBeNull();
    expect(mine?.task.startsWith("task-")).toBe(true);
    const user = (await entryRows(db(), mine?.sessionId ?? "")).find(
      (entry) => entry.kind === "user",
    );
    expect(user?.sender_id).toBeNull();
  }, 60_000);
});

describe("派发跨拍（Q-20）", () => {
  it("拍内没等到代理就绪：第一拍之后任务还在排队、原因「等代理就绪」、不算派发失败、没有发 dispatched；之后的拍置在跑，这时才发", async () => {
    // 代理已经拉起、输出被扣住（outputHeldLauncher）：平台看不到「就绪」，拍内预算再长也等不到。
    const held = outputHeldLauncher();
    const slow = await stageQueue(database.db, await roots.fresh(), {
      apiBase: bridge.base,
      sessions: { launcher: held.launcher },
      tuning: { readyWaitMs: 0 },
    });
    try {
      const p = await newProject(slow.h, "q20ready");
      const taskId = enqueuedId(
        await enqueue(slow.app.app, p.cookie, p.projectId, { text: "慢慢起来的活" }),
      );
      // 第一拍：备名、建沙盒、拉起进程、记账、发话都做了，只有「等就绪」没等到——任务留在排队，不算失败，不发事件。
      await slow.fire();
      const waiting = await taskRow(db(), taskId);
      expect(waiting).toMatchObject({
        status: "queued",
        reason: WAITING_FOR_READY,
        dispatch_failures: 0,
        dispatched_at: null,
      });
      expect(waiting?.sandbox_id).not.toBeNull();
      expect(waiting?.dispatch_started_at).not.toBeNull();
      expect(await queueEvents(db(), "queue.task.dispatched", taskId)).toEqual([]);
      expect(await queueEvents(db(), "queue.task.failed", taskId)).toEqual([]);
      // 代理报了就绪：之后的拍只读快照，置在跑，这时才发 queue.task.dispatched；沙盒还是那一个，话只发过一遍。
      held.release();
      const running = await waitTaskRunning(slow, taskId);
      expect(running).toMatchObject({
        status: "running",
        reason: "",
        dispatch_failures: 0,
        sandbox_id: waiting?.sandbox_id,
      });
      expect(running.dispatched_at).not.toBeNull();
      expect(
        (await queueEvents(db(), "queue.task.dispatched", taskId)).map((event) => event.payload),
      ).toEqual([{ taskId, projectId: p.projectId, sandboxId: waiting?.sandbox_id, attempt: 1 }]);
      expect(await activeSandboxes(db(), p.projectId)).toBe(1);
      const sandboxId = running.sandbox_id;
      if (sandboxId === null) throw new Error("在跑的任务没有沙盒编号");
      const sessionId = (await snapshot(slow, sandboxId))?.sandbox.sessionId ?? "";
      const sent = (await entryRows(db(), sessionId)).filter((entry) => entry.kind === "user");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toBe(`${PLATFORM_PROMPT}\n\n慢慢起来的活`);
      // 收尾：等这一句的回声结束，取消在跑的，下一拍废弃它零提交的沙盒——不给后面的用例留在途的活。
      await waitAgentEntryAfter(slow, sandboxId, 1);
      await waitTurnEnds(slow, sandboxId);
      expect((await act(slow.app.app, p.cookie, p.projectId, taskId, "cancel")).status).toBe(200);
      await slow.tick();
      expect(await activeSandboxes(db(), p.projectId)).toBe(0);
    } finally {
      await slow.stop();
    }
  }, 60_000);
});

describe("一个工程同时只跑一条（Q-15）", () => {
  it("在跑一条、排队一条高优先：连跑三拍拉起进程的次数不变；在跑那条收场后，那一拍的 ③ 才派下一条", async () => {
    const p = await newProject(stage.h, "q15");
    // 第一件不带暗号：假助手只回声、不自己交回执，这条任务稳稳在跑。收场的时机由下面测试自己掌握
    // （2026-11-29 CI 实弹：原来带 FAKE_FAILED 让假助手自己交，慢 runner 上回执在三拍之内就到了，
    // 第三拍已经把第二件派出去，断言「三拍里没有再拉起进程」红）。
    const first = await dispatchTask(stage, p, "第一件，只回声");
    const secondId = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, {
        text: "第二件 FAKE_ASK",
        priority: "high",
      }),
    );
    const launchesBefore = captured.length;
    for (let i = 0; i < 3; i += 1) await stage.tick();
    expect(await activeSandboxes(db(), p.projectId)).toBe(1);
    expect(captured.length, "三拍里没有再拉起进程").toBe(launchesBefore);
    expect(await statusOf(db(), secondId)).toBe("queued");
    // 在跑那条收场：交一份 failed，下一拍置失败、② 把零提交的沙盒废弃、③ 派下一条。
    await receiptFrom(stage, captured, first.sessionId, { status: "failed", report: "不做了" });
    await stage.tick();
    expect(await statusOf(db(), first.taskId)).toBe("failed");
    // 那一拍的 ③ 记账派出了下一条；到在跑可能还要几拍（派发跨拍，规格 Q-20），等到在跑再断言。
    await waitTaskRunning(stage, secondId);
    expect(await statusOf(db(), secondId), dumpWarnings(stage.app)).toBe("running");
    expect(await activeSandboxes(db(), p.projectId)).toBe(1);
  }, 120_000);
});

describe("派哪一条（Q-16）", () => {
  /**
   * 上一拍记账派出的是哪一条：先记了账（发话时刻 dispatch_started_at、沙盒编号 sandbox_id 非空）、还没记进 seen 的头一条
   * （一拍至多派一条）。规格 Q-16 问的是「派哪一条」，派发的第一笔就是记账，所以按记账认，不按「此刻谁在跑」认。
   * 按「谁在跑」认有两个坑（2026-11-30，持续集成 #34 实弹，T-0040）：
   * ① 派发跨拍（规格 Q-20）：助手起得慢时一拍之后任务还在排队、原因「等代理就绪」，工程里没有在跑的——#34 就红在这里；
   * ② 失败得快的任务：等到再看的那一拍已经把它收场并派出了下一条，记下的次序会错位或漏一条。
   */
  async function recordedSince(p: Project, seen: ReadonlySet<string>): Promise<string> {
    const recorded = (await taskRowsOf(db(), p.projectId)).filter(
      (row) => row.dispatch_started_at !== null && !seen.has(row.id),
    );
    expect(recorded, dumpWarnings(stage.app)).toHaveLength(1);
    return recorded[0]?.id ?? "";
  }

  it("入三条 low、normal、high，连跑到三条都派出：次序是 high、normal、low；再入两条并给后入的 low 置顶：下一拍派的是它", async () => {
    const p = await newProject(stage.h, "q16");
    const low = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, {
        text: "低 FAKE_FAILED",
        priority: "low",
      }),
    );
    const normal = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, { text: "中 FAKE_FAILED" }),
    );
    const high = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, {
        text: "高 FAKE_FAILED",
        priority: "high",
      }),
    );
    const order: string[] = [];
    const seen = new Set<string>();
    // 第一拍派出 high。之后每一轮：认下这一拍记账派出的是哪一条，等它到在跑、等它的回执，再跑收场的那一拍
    // （① 置失败、② 废弃零提交的沙盒、③ 派下一条）。
    await stage.tick();
    for (let i = 0; i < 3; i += 1) {
      const dispatchedId = await recordedSince(p, seen);
      seen.add(dispatchedId);
      order.push(dispatchedId);
      const running = await waitTaskRunning(stage, dispatchedId);
      const view = (await sandboxList(stage, p)).find((box) => box.id === running.sandbox_id);
      await waitReceipts(stage, view?.sessionId ?? "", 1);
      await stage.tick();
    }
    expect(order).toEqual([high, normal, low]);
    // 再入两条，给后入的 low 置顶：下一拍记账派出的是它。
    const earlier = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, { text: "后一场的中 FAKE_FAILED" }),
    );
    const later = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, {
        text: "后一场的低 FAKE_FAILED",
        priority: "low",
      }),
    );
    expect((await act(stage.app.app, p.cookie, p.projectId, later, "pin")).status).toBe(200);
    await stage.tick();
    expect(await recordedSince(p, seen)).toBe(later);
    expect(await statusOf(db(), earlier)).toBe("queued");
    // 等它到在跑才去等回执。
    const pinned = await waitTaskRunning(stage, later);
    const pinnedBox = (await sandboxList(stage, p)).find((box) => box.id === pinned.sandbox_id);
    await waitReceipts(stage, pinnedBox?.sessionId ?? "", 1);
    // 收尾：在跑的那条收场，排队的取消，不给后面的用例留在途的活。
    await stage.tick();
    await act(stage.app.app, p.cookie, p.projectId, earlier, "cancel");
  }, 180_000);
});

describe("等人的任务让位（Q-31）", () => {
  it("一条等人、一条排队：下一拍排队那条在跑；沙盒清单里两条任务的沙盒都在", async () => {
    const p = await newProject(stage.h, "q31");
    const first = await dispatchTask(stage, p, "先受阻 FAKE_BLOCKED FAKE_ASK");
    await waitReceipts(stage, first.sessionId, 1);
    await stage.tick();
    expect(await statusOf(db(), first.taskId)).toBe("waiting");
    const second = await dispatchTask(stage, p, "第二件 FAKE_ASK");
    const ids = (await sandboxList(stage, p)).map((sandbox) => sandbox.id).sort();
    expect(ids).toEqual([first.sandboxId, second.sandboxId].sort());
  }, 120_000);
});

describe("同一个工程里连着两条提交任务（第 5 片审查移交项 3，2026-11-30 T-0043 补队列级的用例）", () => {
  it("第一条完成并合入之后，第二条带 FAKE_COMMIT 的经队列收尾也完成并合入：默认分支往前走了一步", async () => {
    const p = await newProject(stage.h, "q24twice");
    const first = await dispatchTask(stage, p, "第一条提交的活 FAKE_COMMIT FAKE_ASK");
    await waitReceipts(stage, first.sessionId, 1);
    await stage.tick();
    expect(await statusOf(db(), first.taskId), dumpWarnings(stage.app)).toBe("done");
    const afterFirst = await bareMain(stage.h, p.projectId);
    const second = await dispatchTask(stage, p, "第二条提交的活 FAKE_COMMIT FAKE_ASK");
    await waitReceipts(stage, second.sessionId, 1);
    await stage.tick();
    const row = await taskRow(db(), second.taskId);
    expect(row?.status, dumpWarnings(stage.app)).toBe("done");
    // 同名同内容的文件已经在默认分支上：假助手没东西可提交时交一个空提交（T-0042），分支上有提交可合，照常合入。
    expect(row?.reason).toContain("合入");
    expect(row?.merge_commit).toBe(await bareMain(stage.h, p.projectId));
    expect(row?.merge_commit).not.toBe(afterFirst);
    expect(await activeSandboxes(db(), p.projectId)).toBe(0);
  }, 120_000);
});
