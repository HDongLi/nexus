import type { Db } from "@nexus/db";
import { createQueueRepo, type QueueRepo } from "@nexus/queue";
import { sql } from "drizzle-orm";
import { dumpWarnings } from "./kit.ts";
import { credentialOf, postReceipt } from "./queue.ts";
import { enqueue, enqueuedId, taskRow, type QueueStage, type QueueTaskRow } from "./queue-stage.ts";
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

/** 入队并放掉叫醒的那一拍：任务派出去、置在跑。不成就把应用的 warn/error 摊开。 */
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
  const row = await taskRow(stage.harnessDb(), taskId);
  if (row === undefined || row.sandbox_id === null || row.status !== "running") {
    throw new Error(
      `任务没有置在跑：${String(row?.status)} ${String(row?.reason)}；${dumpWarnings(stage.app)}`,
    );
  }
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
