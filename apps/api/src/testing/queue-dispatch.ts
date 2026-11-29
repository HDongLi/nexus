import type { Db } from "@nexus/db";
import { createQueueRepo, type QueueRepo } from "@nexus/queue";
import { createSpawnLauncher, type ProcessLauncher } from "@nexus/sessions";
import { PassThrough } from "node:stream";
import { sql } from "drizzle-orm";
import { dumpWarnings } from "./kit.ts";
import { credentialOf, postReceipt } from "./queue.ts";
import {
  enqueue,
  enqueuedId,
  taskRow,
  taskRowsOf,
  type QueueStage,
  type QueueTaskRow,
} from "./queue-stage.ts";
import { sandboxDirOf, type SandboxView } from "./sandboxes.ts";
import { SESSIONS } from "./sessions.ts";

/**
 * 队列集成测试里派发一类的小抄（2026-11-29，T-0035）：派出去一条、等回执、看沙盒。
 * 等待一律「等到条件成立」并有上限，不睡固定时长（设计 05「验证」；全套并跑下固定时长输过，审查 D-02）。
 * 只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

const WAIT_MS = 30_000;

/**
 * 轮询到条件成立；超时把提示连同现场一起抛出来。
 * 现场由调用方给（任务行、会话快照之类），红的时候才知道卡在哪一步（2026-11-29 CI 实弹：
 * 「等不到合进去」在 Linux 上一轮一轮地红，注解里只有这一句，看不出是回执没到、会话还在忙、
 * 还是合入回了别的——本机 Windows 又绿，没处复现）。
 */
export async function untilThat(
  what: string,
  probe: () => Promise<boolean>,
  scene?: () => Promise<string>,
): Promise<void> {
  const deadline = performance.now() + WAIT_MS;
  for (;;) {
    if (await probe()) return;
    if (performance.now() > deadline) {
      const around =
        scene === undefined
          ? ""
          : `；现场：${await scene().catch((err: unknown) => `现场读不出来 ${String(err)}`)}`;
      throw new Error(`等不到「${what}」${around}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

export interface Dispatched {
  taskId: string;
  row: QueueTaskRow;
  sandboxId: string;
  sessionId: string;
}

/** 这个沙盒和它会话此刻的样子（会话模块的只读快照，派发器一拍里看的就是它）。 */
export function snapshot(stage: QueueStage, sandboxId: string) {
  return stage.app.sessions.service.sandboxSnapshot(sandboxId);
}

/**
 * 任务还在排队、等代理就绪时原因里的那句话：modules/queue/dispatch.ts 的 WAITING_FOR_READY。
 * 模块出口（index.ts）没有导出这个常量，测试不伸进模块的内部文件去拿（依赖方向检查会拦），照 queue-dispatch-failures
 * 的现有办法写字面量（2026-11-30 T-0040 申报）。模块自己的 shared.test.ts 钉着常量等于这串字：那边改了字，
 * 这里认不出来，用到它的用例会当场摊开抛出，不会悄悄等错。
 */
export const WAITING_FOR_READY = "等代理就绪";

/** 等一条任务到在跑的上限（真时间），和两拍之间让出去的真时间（见 waitTaskRunning）。 */
const RUNNING_WAIT_MS = 30_000;
const RUNNING_PAUSE_MS = 100;

/** 等不到的时候把现场摊开：这个工程的全部任务行（状态、原因、派发失败计数、沙盒编号、发话时刻、会话状态）。 */
async function runningScene(stage: QueueStage, projectId: string): Promise<string> {
  const lines: string[] = [];
  for (const row of await taskRowsOf(stage.harnessDb(), projectId)) {
    const session =
      row.sandbox_id === null
        ? undefined
        : await snapshot(stage, row.sandbox_id)
            .then((snap) => snap?.session)
            .catch(() => undefined);
    lines.push(
      `任务 ${row.id} status=${row.status} reason=${JSON.stringify(row.reason)} 派发失败计数=${String(row.dispatch_failures)} 沙盒=${String(row.sandbox_id)} 发话时刻=${String(row.dispatch_started_at)} 置在跑时刻=${String(row.dispatched_at)}` +
        (session === undefined
          ? ""
          : `；会话 ${session.status}${session.lastExitReason === null ? "" : `（${session.lastExitReason}）`}`),
    );
  }
  return `工程 ${projectId} 的任务行：\n${lines.join("\n")}\n${dumpWarnings(stage.app)}`;
}

/**
 * 等这一条任务到在跑，回在跑的那一行（2026-11-30，T-0040）。
 * 派发是跨拍的（规格 Q-20）：拍内没等到代理就绪，任务留在排队、原因「等代理就绪」，不算派发失败，之后每一拍只读快照再看。
 * 所以「跑了一拍」不等于「在跑」——慢机器上助手起得慢，拍内预算（FAST_READY 的 6 秒）不够，持续集成 #34 就红在
 * 「一拍之后工程里没有在跑的任务」（queue-dispatch 的 Q-16）。
 * 还在排队、原因对得上就再跑一拍，拍与拍之间让出一点真时间给代理进程的输出（不空转）。
 * 排队而原因是别的（没有派成、等工位、这一拍根本没记账派出），或者已经收场：那是用例没料到的结局，当场摊开抛出，
 * 不替它重试——重试会把真正的失败原因刷成「连续 3 次没有派成」，也会把「这一拍该派出却没派」盖成晚一拍才派出。
 * 过了上限同样摊开抛出。
 */
export async function waitTaskRunning(stage: QueueStage, taskId: string): Promise<QueueTaskRow> {
  const deadline = performance.now() + RUNNING_WAIT_MS;
  for (;;) {
    const row = await taskRow(stage.harnessDb(), taskId);
    if (row === undefined) throw new Error(`任务 ${taskId} 不在库里`);
    if (row.status === "running") return row;
    const waitingForReady = row.status === "queued" && row.reason === WAITING_FOR_READY;
    if (!waitingForReady || performance.now() > deadline) {
      const notRecorded =
        row.dispatch_started_at === null && row.status === "queued" ? "（这一拍没有记账派出）" : "";
      throw new Error(
        `等不到「任务在跑」：此刻 status=${row.status} reason=${JSON.stringify(row.reason)} 派发失败计数=${String(row.dispatch_failures)}${notRecorded}；现场：${await runningScene(stage, row.project_id)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, RUNNING_PAUSE_MS));
    await stage.tick();
  }
}

/**
 * 派发器有没有把一拍的异常记成 error（level 50、step 是 dispatch）：「置在跑那一步写入之后抛错」的场景靠它认出那一拍——
 * 拍内没等到代理就绪的拍走不到那一步、不炸（派发跨拍，规格 Q-20），武装着桩一拍到它炸了为止。
 */
export function dispatchErrorLogged(stage: QueueStage): boolean {
  return stage.app.log.entries().some((entry) => entry.level === 50 && entry.step === "dispatch");
}

/**
 * 真拉起，但扣住代理的标准输出：release() 之后才转给监管器（2026-11-30，T-0040）。平台的「就绪」只认代理 stdout 里
 * 的那一行，扣住它就是「代理还没起来」，拍内等多久都等不到——要「一拍之后还在排队」的场景（派发跨拍，规格 Q-20）用它。
 * 只把 readyWaitMs 调成 0 不可靠：本机实测假助手在拍内第一次读快照之前就已经就绪，那一拍之后在不在排队看机器快慢。
 */
export function outputHeldLauncher(): { launcher: ProcessLauncher; release(): void } {
  const spawn = createSpawnLauncher();
  const held: Array<{ real: NodeJS.ReadableStream | null; gate: PassThrough }> = [];
  const launcher: ProcessLauncher = (options) => {
    const proc = spawn(options);
    const gate = new PassThrough();
    held.push({ real: proc.stdout, gate });
    return {
      pid: proc.pid,
      stdout: gate,
      stderr: proc.stderr,
      writeLine: (line) => proc.writeLine(line),
      onExit: (callback) => proc.onExit(callback),
      requestExit: () => proc.requestExit(),
      forceKill: () => proc.forceKill(),
    };
  };
  return {
    launcher,
    release: () => {
      for (const { real, gate } of held.splice(0)) real?.pipe(gate);
    },
  };
}

/**
 * 把任何拉起器变成「真进程一起来就退出」的：命令换成立刻退出的 node，别的（环境、目录、计数）照原样（2026-11-30 T-0041，
 * 审查 D-02 的景一）。用法：capturingLauncher(launched, exitAtOnce())——launched.length 就是启动器被调的次数。
 * 不用桩的原因：真进程退了，会话模块走的是真的收尾（状态落库、退出原因 exited），和实弹一样。
 */
export function exitAtOnce(inner: ProcessLauncher = createSpawnLauncher()): ProcessLauncher {
  return (options) => inner({ ...options, command: [process.execPath, "-e", "process.exit(7)"] });
}

/**
 * 永不就绪、但请它退出就退的拉起器（2026-11-30 T-0041，审查 D-02 的「过了就绪窗还卡在启动中」）。
 * 和会话测试里 hangingLauncher 的差别只在 requestExit：那个要等宽限强杀才死（真等 10 秒），这个当场报退出。
 * 派发重发之前要先强停卡在启动中的会话，会话模块要等旧进程落定才起新的——用这个桩，那一拍不等。
 */
export function stuckLauncher(calls: string[] = []): ProcessLauncher {
  return () => {
    calls.push("launch");
    const exits: Array<(code: number | null) => void> = [];
    return {
      pid: 4_000_000 + calls.length,
      stdout: new PassThrough(),
      stderr: null,
      writeLine() {
        // 收下但不回话：卡在启动中的桩。
      },
      onExit(callback) {
        exits.push(callback);
      },
      requestExit() {
        for (const callback of exits.splice(0)) callback(0);
      },
      async forceKill() {
        for (const callback of exits.splice(0)) callback(137);
      },
    };
  };
}

/**
 * 入队并放掉叫醒的那一拍，等到任务在跑（拍内没等到代理就绪的，之后一拍一拍看到在跑，见 waitTaskRunning）。
 * 不成就把现场摊开。回这一条、在跑的那一行、沙盒和会话。
 */
export async function dispatchTask(
  stage: QueueStage,
  p: { cookie: string; projectId: string },
  text: string,
  extra: Record<string, unknown> = {},
): Promise<Dispatched> {
  const taskId = enqueuedId(
    await enqueue(stage.app.app, p.cookie, p.projectId, { text, ...extra }),
  );
  await stage.fire();
  const row = await waitTaskRunning(stage, taskId);
  if (row.sandbox_id === null) throw new Error("在跑的任务没有沙盒编号");
  const snap = await snapshot(stage, row.sandbox_id);
  if (snap === undefined) throw new Error("任务的沙盒读不出来");
  return { taskId, row, sandboxId: row.sandbox_id, sessionId: snap.sandbox.sessionId };
}

export async function receiptCount(db: Db, sessionId: string): Promise<number> {
  const rows = await db.execute(
    sql`select count(*)::int as n from receipts where session_id = ${sessionId}`,
  );
  return (rows.rows as Array<{ n: number }>)[0]?.n ?? 0;
}

/** 一个会话的回执序号，升序。序号是全库的一个序列，不是每个会话从 1 数（断言别写死）。 */
export async function receiptSeqs(db: Db, sessionId: string): Promise<number[]> {
  const rows = await db.execute(
    sql`select seq::int as seq from receipts where session_id = ${sessionId} order by seq`,
  );
  return (rows.rows as Array<{ seq: number }>).map((row) => row.seq);
}

/** 等一个会话的回执到 count 份，再等它这一轮结束（任务模式的假助手在一轮结束之后才交回执）。 */
export async function waitReceipts(
  stage: QueueStage,
  sessionId: string,
  count: number,
): Promise<void> {
  await untilThat(`${String(count)} 份回执`, async () => {
    const snap = await snapshotOfSession(stage, sessionId);
    return (
      snap !== undefined &&
      snap.session?.working === false &&
      (await receiptCount(stage.harnessDb(), sessionId)) >= count
    );
  });
}

/** 等这个沙盒的会话不在处理中。 */
export async function waitTurnEnds(stage: QueueStage, sandboxId: string): Promise<void> {
  await untilThat("这一轮结束", async () => {
    return (await snapshot(stage, sandboxId))?.session?.working === false;
  });
}

/**
 * 等代理对 seq 之后收到的那句话「开工再收工」：先等它在 seq 之后留下条目（这一轮真的开始过），
 * 再等这一轮结束。只等「不在处理中」会在消息刚投出、这一轮还没开始时就立刻返回（下面的
 * waitAgentEntryAfter 的注释），紧跟的操作就撞在代理开工的头上——合入回「在忙」，一拍一拍地等
 * （2026-11-29 CI 实弹：Q-27 冲突后等解冲突指令那一轮，Linux 上稳定红「等不到合进去」）。
 */
export async function waitTurnSettledAfter(
  stage: QueueStage,
  sandboxId: string,
  seq: number,
): Promise<void> {
  await waitAgentEntryAfter(stage, sandboxId, seq);
  await waitTurnEnds(stage, sandboxId);
}

/**
 * 等代理在那句真人条目（seq）之后留下条目：人回了话、代理报开始处理的证据（规格 Q-32 的回话那一条）。
 * 只等「不在处理中」不够——消息刚投出去、这一轮还没开始时它也成立（2026-11-29 实弹：假助手的回声晚了上百毫秒）。
 */
export async function waitAgentEntryAfter(
  stage: QueueStage,
  sandboxId: string,
  seq: number,
): Promise<void> {
  await untilThat("代理开工", async () => {
    return ((await snapshot(stage, sandboxId))?.session?.lastAgentEntrySeq ?? 0) > seq;
  });
}

export async function snapshotOfSession(stage: QueueStage, sessionId: string) {
  const rows = await stage
    .harnessDb()
    .execute(sql`select id from sandboxes where session_id = ${sessionId}`);
  const id = (rows.rows as Array<{ id: string }>)[0]?.id;
  return id === undefined ? undefined : snapshot(stage, id);
}

/** 一个工程里在役的沙盒数（没合入、没废弃；队列建没建沙盒看它）。 */
export async function activeSandboxes(db: Db, projectId: string): Promise<number> {
  const rows = await db.execute(
    sql`select count(*)::int as n from sandboxes where project_id = ${projectId} and discarded_at is null and merged_at is null`,
  );
  return (rows.rows as Array<{ n: number }>)[0]?.n ?? 0;
}

/** 从沙盒清单那条路由读（页面看到的形状）。 */
export async function sandboxList(
  stage: QueueStage,
  p: { cookie: string; projectId: string },
): Promise<SandboxView[]> {
  const res = await stage.app.app.request(SESSIONS.sandboxesOf(p.projectId), {
    headers: { host: "127.0.0.1:4261", cookie: p.cookie },
  });
  if (res.status !== 200) throw new Error(`沙盒清单没有回 200：${String(res.status)}`);
  return ((await res.json()) as { sandboxes: SandboxView[] }).sandboxes;
}

/** 清单里的一个沙盒；不在清单里（已废弃的不在）就摊开说清楚。 */
export async function viewOf(
  stage: QueueStage,
  p: { cookie: string; projectId: string },
  sandboxId: string,
): Promise<SandboxView> {
  const view = (await sandboxList(stage, p)).find((sandbox) => sandbox.id === sandboxId);
  if (view === undefined) throw new Error(`沙盒 ${sandboxId} 不在清单里`);
  return view;
}

/** 这个沙盒的工作树目录。 */
export function sandboxDir(stage: QueueStage, projectId: string, task: string): string {
  return sandboxDirOf(stage.h, projectId, task);
}

/**
 * 用会话凭据替代理交一份回执：场景要「代理隔很久才交」「交的时候还在长回合里」，
 * 假助手的任务模式交不出这种时序。凭据是拉起时从环境里抄下来的那一个（A-25）。回这份回执的序号。
 */
export async function receiptFrom(
  stage: QueueStage,
  captured: ReadonlyArray<NodeJS.ProcessEnv>,
  sessionId: string,
  body: {
    status: "done" | "blocked" | "failed";
    report: string;
    asks?: unknown;
    audience?: "user" | "platform";
  },
): Promise<number> {
  const token = credentialOf(captured, sessionId);
  if (token === undefined) throw new Error("没有抄到这个会话的凭据");
  const posted = await postReceipt(stage.app, token, body);
  if (posted.status !== 201) throw new Error(`交回执没有回 201：${String(posted.status)}`);
  return posted.receipt.seq;
}

/** 数拍的仓储：每跑一拍，队列读一次「哪些工程有活」，在这里计数。 */
export function countingRepo(): { repo: QueueRepo; ticks(): number } {
  const real = createQueueRepo();
  let count = 0;
  return {
    repo: {
      ...real,
      async projectsWithOpenWork(ex) {
        count += 1;
        return real.projectsWithOpenWork(ex);
      },
    },
    ticks: () => count,
  };
}
