import type { DatabaseHandle, Db } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activeSandboxes,
  dispatchTask,
  receiptFrom,
  sandboxDir,
  untilThat,
  viewOf,
  waitAgentEntryAfter,
  waitTurnEnds,
  waitTurnSettledAfter,
} from "./testing/queue-dispatch.ts";
import {
  dirtyFile,
  isMergeCall,
  isRemoveCall,
  mergeMainIn,
  retitleReadme,
} from "./testing/queue-git.ts";
import {
  queueEvents,
  say,
  stageQueue,
  statusOf,
  taskRow,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { call, createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import {
  sandboxRowOf,
  startReceiptBridge,
  taskAssistants,
  waitSettled,
  type ReceiptBridge,
} from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  bareMain,
  commitIn,
  moveMainOnLine,
  mutableGit,
  newProject,
  recordingGit,
  stopSession,
} from "./testing/sandboxes.ts";
import { capturingLauncher, entryRows, FAKE_ASSISTANT, SESSIONS } from "./testing/sessions.ts";

/**
 * 转给人（规格 Q-27 到 Q-29）：合入撞冲突、停下了却没交回执的三种、进程不在了的两种。
 * 这些场景要「代理隔很久才交」的时序，回执多半是真凭据替它交的；等都是等到条件成立。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let stage: QueueStage;
let captured: Array<NodeJS.ProcessEnv>;
let gitCalls: string[][];
const swaps = mutableGit();
const db = (): Db => database.db;

const count = (hit: (args: readonly string[]) => boolean): number => gitCalls.filter(hit).length;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  bridge = await startReceiptBridge(() => stage.app.app);
  captured = [];
  gitCalls = [];
  stage = await stageQueue(database.db, await roots.fresh(), {
    apiBase: bridge.base,
    sessions: { launcher: capturingLauncher(captured) },
    git: recordingGit(gitCalls, swaps.runner),
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await bridge.close();
  await roots.removeAll();
  await database.close();
});

/** 派一条（回声，不交回执），在它的沙盒里改 README 的标题并提交。 */
async function dispatchedWithRetitledReadme(
  p: { cookie: string; projectId: string },
  text: string,
  line: string,
) {
  const run = await dispatchTask(stage, p, text);
  await waitAgentEntryAfter(stage, run.sandboxId, 1);
  await waitTurnEnds(stage, run.sandboxId);
  await retitleReadme(
    sandboxDir(stage, p.projectId, (await viewOf(stage, p, run.sandboxId)).task),
    line,
  );
  return run;
}

/** 等不到的时候把现场摊开：任务行、会话快照、应用的 warn/error（2026-11-29 CI 实弹补）。 */
async function sceneOf(run: { taskId: string; sandboxId: string }): Promise<string> {
  const row = await taskRow(db(), run.taskId);
  const snap = await stage.app.sessions.service.sandboxSnapshot(run.sandboxId);
  return `任务 status=${String(row?.status)} reason=${String(row?.reason)} rounds=${String(row?.conflict_rounds)} mergeFailures=${String(row?.merge_failures)} receiptSeq=${String(row?.receipt_seq)}；会话 ${JSON.stringify(snap?.session ?? null)}；日志 ${dumpWarnings(stage.app)}`;
}

describe("合入撞冲突（Q-27）", () => {
  it("主线与沙盒改了同一行：交 done 合入回冲突，任务仍在跑、原因含「冲突」，代理收到解冲突的指令；把主线并进来再交 done：合入成功", async () => {
    const p = await newProject(stage.h, "q27a");
    const run = await dispatchedWithRetitledReadme(p, "改一下说明书的标题", "沙盒里的标题");
    await moveMainOnLine(stage.h, p, "主线上的标题");
    await receiptFrom(stage, captured, run.sessionId, { status: "done", report: "做完了" });
    await stage.tick();
    const row = await taskRow(db(), run.taskId);
    expect(row?.status, dumpWarnings(stage.app)).toBe("running");
    expect(row?.reason).toContain("冲突");
    expect(row?.conflict_rounds).toBe(1);
    // 代理收到解冲突的指令：轨迹里派发那一条之后多了一条平台写的条目。
    const later = (await entryRows(db(), run.sessionId)).filter((entry) => entry.seq > 2);
    expect(later.some((entry) => entry.kind === "user")).toBe(true);
    // 代理把主线并进来（冲突处写死）、再交 done：合入成功，任务完成。
    // 先等代理对解冲突指令的那一轮回声开工再收工——只等「不在处理中」会在指令刚投出、这一轮
    // 还没开始时立刻返回，接着交的 done 就撞在开工的头上，合入一拍一拍地回「在忙」
    // （2026-11-29 CI 实弹：Linux 上稳定红「等不到合进去」）。
    const dispatchSeq = (await entryRows(db(), run.sessionId)).length;
    await waitTurnSettledAfter(stage, run.sandboxId, dispatchSeq);
    await mergeMainIn(
      sandboxDir(stage, p.projectId, (await viewOf(stage, p, run.sandboxId)).task),
      "合起来的标题",
    );
    await receiptFrom(stage, captured, run.sessionId, { status: "done", report: "解完冲突了" });
    await untilThat(
      "合进去",
      async () => {
        await stage.tick();
        return (await statusOf(db(), run.taskId)) === "done";
      },
      () => sceneOf(run),
    );
    const done = await taskRow(db(), run.taskId);
    expect(done?.reason).toContain("合入");
    expect(done?.merge_commit).toBe(await bareMain(stage.h, p.projectId));
  }, 120_000);

  it("每轮只交 done 不解冲突：第 5 轮之后任务在等人，原因含「5 轮」，默认分支不变，沙盒留着", async () => {
    const p = await newProject(stage.h, "q27b");
    const run = await dispatchedWithRetitledReadme(p, "又改标题", "还是沙盒里的标题");
    await moveMainOnLine(stage.h, p, "主线又改了标题");
    const head = await bareMain(stage.h, p.projectId);
    let lastSeq = 0;
    // 上一轮冲突派的解冲突指令要先被代理开工再收工，这一轮的 done 才不会撞在忙头上
    // （只等「不在处理中」会在指令刚投出、这一轮还没开始时立刻返回，2026-11-29 CI 实弹）。
    // 每轮开头记下当时的条目数：下一轮就等代理在这之后留下条目。第一轮之前没有指令。
    let seenBefore = (await entryRows(db(), run.sessionId)).length;
    for (let round = 1; round <= 5; round += 1) {
      if (round > 1) await waitTurnSettledAfter(stage, run.sandboxId, seenBefore);
      seenBefore = (await entryRows(db(), run.sessionId)).length;
      lastSeq = await receiptFrom(stage, captured, run.sessionId, {
        status: "done",
        report: `第 ${String(round)} 轮只交 done`,
      });
      // 冲突之后会话模块给代理派了解冲突的指令，代理回声的那一轮要先结束，合入才不看「在忙」：一拍一拍到这一轮记上。
      await untilThat(`第 ${String(round)} 轮`, async () => {
        await stage.tick();
        const row = await taskRow(db(), run.taskId);
        return row?.conflict_rounds === round;
      });
    }
    const row = await taskRow(db(), run.taskId);
    expect(row?.status).toBe("waiting");
    expect(row?.reason).toContain("5 轮");
    expect(await bareMain(stage.h, p.projectId)).toBe(head);
    expect(await activeSandboxes(db(), p.projectId)).toBe(1);
    expect((await queueEvents(db(), "queue.task.waiting", run.taskId))[0]?.payload).toMatchObject({
      cause: "conflict",
      receiptSeq: lastSeq,
    });
  }, 180_000);
});

describe("停下了却没交回执（Q-28）", () => {
  /** 拨过空闲时限跑一拍，回任务行。 */
  async function idleTick(taskId: string): Promise<ReturnType<typeof taskRow>> {
    // 空闲从它最近一次报开始处理或报结束处理起算（Q-28）：派发后紧跟的那一拍若看到它还在处理，起算点就清掉、
    // 下一拍才重新起算——所以拨一次表不一定够，一拍一拍到它转为人（2026-11-29 全套并跑实弹）。
    await untilThat("空闲够了转等人", async () => {
      stage.clock.tick(15 * 60_000 + 1_000);
      await stage.tick();
      return (await statusOf(db(), taskId)) === "waiting";
    });
    return taskRow(db(), taskId);
  }

  it("假助手回一段话就停：拨到第 15 分钟，任务是等人，原因含「没有交回执」，不合入、不废弃，沙盒还在", async () => {
    const p = await newProject(stage.h, "q28a");
    const run = await dispatchTask(stage, p, "回一句话就行");
    await waitAgentEntryAfter(stage, run.sandboxId, 1);
    await waitTurnEnds(stage, run.sandboxId);
    gitCalls.length = 0;
    const row = await idleTick(run.taskId);
    expect(row?.status, dumpWarnings(stage.app)).toBe("waiting");
    expect(row?.reason).toContain("没有交回执");
    expect(row?.reason).toContain("分支上没有改动");
    expect(count(isMergeCall)).toBe(0);
    expect(count(isRemoveCall)).toBe(0);
    expect(await activeSandboxes(db(), p.projectId)).toBe(1);
    expect((await sandboxRowOf(db(), run.sandboxId))?.discarded_at).toBeNull();
    expect((await queueEvents(db(), "queue.task.waiting", run.taskId))[0]?.payload).toEqual({
      taskId: run.taskId,
      projectId: p.projectId,
      sandboxId: run.sandboxId,
      cause: "stalled",
    });
  }, 90_000);

  it("假助手停下之后分支上有提交：拨到第 15 分钟，任务是等人，原因含「分支上有改动」，合入的调用数是 0", async () => {
    const p = await newProject(stage.h, "q28b");
    const run = await dispatchTask(stage, p, "先干一下");
    await waitAgentEntryAfter(stage, run.sandboxId, 1);
    await waitTurnEnds(stage, run.sandboxId);
    await commitIn(
      sandboxDir(stage, p.projectId, (await viewOf(stage, p, run.sandboxId)).task),
      "没交回执的一笔",
    );
    gitCalls.length = 0;
    const row = await idleTick(run.taskId);
    expect(row?.status, dumpWarnings(stage.app)).toBe("waiting");
    expect(row?.reason).toContain("分支上有改动");
    expect(count(isMergeCall)).toBe(0);
  }, 90_000);

  it("只在工作树里放一个没提交的文件：同样在等人", async () => {
    const p = await newProject(stage.h, "q28c");
    const run = await dispatchTask(stage, p, "顺手改一点");
    await waitAgentEntryAfter(stage, run.sandboxId, 1);
    await waitTurnEnds(stage, run.sandboxId);
    await dirtyFile(
      sandboxDir(stage, p.projectId, (await viewOf(stage, p, run.sandboxId)).task),
      "没提交的笔记.txt",
    );
    const row = await idleTick(run.taskId);
    expect(row?.status, dumpWarnings(stage.app)).toBe("waiting");
    expect(row?.reason).toContain("分支上有改动");
  }, 90_000);
});

describe("进程不在了（Q-29）", () => {
  it("代理处理到一半自己退出：任务在等人，原因含「退出」；平台没有重发，也没有合入", async () => {
    // 会话换成一个处理到一半自己退出的助手（A-21）：消息一到，报了开始、交了一段，进程没了。
    const exiters = await stageQueue(database.db, stage.h.root, {
      apiBase: bridge.base,
      assistants: [
        ...taskAssistants(),
        {
          id: "exit",
          name: "半路退出的任务助手",
          command: [process.execPath, FAKE_ASSISTANT],
          env: { FAKE_MODE: "self_exit", FAKE_TASK_MODE: "1" },
        },
      ],
      sessions: { launcher: capturingLauncher(captured) },
      git: recordingGit(gitCalls, swaps.runner),
    });
    try {
      const p = await newProject(exiters.h, "q29a");
      const run = await dispatchTask(exiters, p, "做到一半会退出的活");
      // 先停掉派发时拉起的那个，再点名半路退出的助手重新启动：下一条消息一来它就退出。
      await stopSession(exiters.h, p, run.sessionId);
      const started = await call(exiters.app.app, SESSIONS.start(p.projectId, run.sessionId), {
        method: "POST",
        cookie: p.cookie,
        body: { assistant: "exit" },
      });
      expect(started.status).toBe(200);
      expect((await say(exiters, p, run.sessionId, "接着做")).status).toBe(201);
      await waitSettled(database.db, run.sessionId, "exited");
      gitCalls.length = 0;
      await exiters.tick();
      const row = await taskRow(db(), run.taskId);
      expect(row?.status, dumpWarnings(exiters.app)).toBe("waiting");
      expect(row?.reason).toContain("退出");
      // 平台没有重发：会话里的用户条目只有派发那一条和人回的那一句；也没有合入。
      const sent = (await entryRows(db(), run.sessionId)).filter((entry) => entry.kind === "user");
      expect(sent).toHaveLength(2);
      expect(count(isMergeCall)).toBe(0);
      expect((await queueEvents(db(), "queue.task.waiting", run.taskId))[0]?.payload).toMatchObject(
        { cause: "exited" },
      );
    } finally {
      await exiters.stop();
    }
  }, 120_000);

  it("人在会话页停掉这个会话：任务在等人，原因含「被停」；平台没有重发，也没有合入", async () => {
    const p = await newProject(stage.h, "q29b");
    const run = await dispatchTask(stage, p, "会被人在会话页停掉");
    await waitAgentEntryAfter(stage, run.sandboxId, 1);
    await waitTurnEnds(stage, run.sandboxId);
    await stopSession(stage.h, p, run.sessionId);
    gitCalls.length = 0;
    await stage.tick();
    const row = await taskRow(db(), run.taskId);
    expect(row?.status, dumpWarnings(stage.app)).toBe("waiting");
    expect(row?.reason).toContain("被停");
    // 平台没有重发：会话里的用户条目只有派发那一条；也没有合入。
    const sent = (await entryRows(db(), run.sessionId)).filter((entry) => entry.kind === "user");
    expect(sent).toHaveLength(1);
    expect(count(isMergeCall)).toBe(0);
    expect((await queueEvents(db(), "queue.task.waiting", run.taskId))[0]?.payload).toMatchObject({
      cause: "stopped",
    });
  }, 90_000);
});
