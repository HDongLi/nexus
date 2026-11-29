import type { ReceiptRow, SandboxRow } from "./repo.ts";
import type { ExitReason, SessionsContext } from "./shared.ts";

/**
 * 队列要的两条只读查询（2026-11-29，第 5 片加盖；规格 Q-51、设计 05「会话模块要加的几样」第 6 条）。
 * 只读库：不跑 git、不探进程、不挂路由。派发器一拍里判「停了没」「在不在处理」「人回没回话」
 * 「有没有新回执」全靠它们（设计 05「派发器」的只读库前提，规格 Q-46）。
 * 代理报开始处理那一刻库里没有留痕（working 只是一个布尔），所以队列用「其后有没有代理的条目」当开工的证据。
 */

export interface SandboxSnapshot {
  /** 记账列原样，含 mergedById。 */
  sandbox: SandboxRow;
  /** 这个沙盒的会话；行不在了才是 undefined（一个沙盒一个会话，正常都在）。 */
  session:
    | {
        status: "stopped" | "starting" | "running";
        working: boolean;
        lastSeq: number;
        lastExitReason: ExitReason | null;
        /** 最后一条真人发的消息（kind 是 user、senderId 非空）；没有是 null。 */
        lastHumanEntry: { seq: number; at: Date; senderId: string } | null;
        /** 最后一条代理条目的序号，没有是 0。 */
        lastAgentEntrySeq: number;
      }
    | undefined;
  /** 这个会话最大的回执序号，没有是 0。 */
  lastReceiptSeq: number;
}

/** 一个沙盒和它会话的当前状态。沙盒不存在回 undefined；不判可见性——调用方是平台自己。 */
export async function sandboxSnapshot(
  ctx: SessionsContext,
  sandboxId: string,
): Promise<SandboxSnapshot | undefined> {
  const { db, repo } = ctx.deps;
  const sandbox = await repo.findSandboxById(db, sandboxId);
  if (sandbox === undefined) return undefined;
  const session = await repo.findSessionById(db, sandbox.sessionId);
  const human = session === undefined ? undefined : await repo.lastHumanEntry(db, session.id);
  return {
    sandbox,
    session:
      session === undefined
        ? undefined
        : {
            status: session.status as "stopped" | "starting" | "running",
            working: session.working,
            lastSeq: session.lastSeq,
            lastExitReason: (session.lastExitReason ?? null) as ExitReason | null,
            // 查询条件已经是「senderId 非空」，读出来是空只可能是列形状变了：按没有处理，不编一个发送人。
            lastHumanEntry:
              human !== undefined && human.senderId !== null
                ? { seq: human.seq, at: human.at, senderId: human.senderId }
                : null,
            lastAgentEntrySeq: await repo.lastAgentEntrySeq(db, session.id),
          },
    lastReceiptSeq: await repo.lastReceiptSeqOfSession(db, sandbox.sessionId),
  };
}

/**
 * 一个会话在某个序号之后的回执：升序、至多 limit 条。队列的回执游标用（规格 Q-33 只认之后的回执）。
 * 不过可见性——调用方是平台自己；接口上的读回执（A-63）是另一个方法。
 */
export async function sessionReceipts(
  ctx: SessionsContext,
  sessionId: string,
  after: number,
  limit: number,
): Promise<ReceiptRow[]> {
  return ctx.deps.repo.receiptsAfter(ctx.deps.db, after, limit, { sessionId });
}
