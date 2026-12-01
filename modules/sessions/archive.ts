import type { Tx } from "@nexus/db";
import { actorIdField } from "./actor.ts";
import { SESSION_ARCHIVED } from "./events.ts";
import { loadVisibleSession } from "./lifecycle.ts";
import type { SessionRow } from "./repo.ts";
import { stopLoadedSession } from "./stop.ts";
import type { Caller, SessionsContext, Supervisor } from "./shared.ts";

/**
 * 收起会话（2026-12-01 T-0065，规格 A-75 到 A-77）。产品负责人试用后的反馈「新建的聊天位删不掉」，
 * 裁定是**只从清单里收起，记录和对话轨迹都留着**：真删记录、「查看已收起的会话」、恢复收起，这次都不做。
 * 旧系统的会话只是 tmux 的会话名，在不在全靠每次去问，所以从来没有这个问题；新版会话是库里的一行，
 * 要有一个让它从清单里退场的动作。
 *
 * 三条路都落在 archiveSessionInTx 这一段上，写入和发事件在同一个事务里（A-69）：
 *   - 人收聊天位：第十八条路由 DELETE …/sessions/{sessionId}（archiveSession）；
 *   - 废弃沙盒时连带收起它的会话（A-57 勘误、A-77）：sandboxes.ts 的 discardSandbox 在它自己的记账事务里调；
 *   - 启动对账补账（A-78）不走这里：它不发事件，住在 reconcile.ts。
 *
 * 放在单独的文件只因为 lifecycle.ts、sandboxes.ts、index.ts 都贴着铁律 8 的行数上限；停止那一段（stop.ts）
 * 是为此从 lifecycle.ts 原样搬出来的，收起和停止路由共用它。
 */

export type ArchiveSessionResult =
  | { kind: "ok"; session: SessionRow }
  | { kind: "not_found" }
  /** 主会话一个工程恰一个，不收起（A-75）。 */
  | { kind: "main_session" }
  /** 沙盒会话跟着沙盒走，废弃沙盒时才收起（A-77）。 */
  | { kind: "sandbox_session" };

/**
 * 收起一个聊天位（规格 A-75）。次序：看不见或不属于这个工程 → 404；主会话、沙盒会话 → 409；
 * 已经收起的 → 回它原样，什么都不做、不发事件；在跑或启动中的先走停止那一条路（和停止路由同一段代码，
 * 退出原因按人停的记）；然后同一个事务里写 archived_at、发 sessions.session.archived。
 * 记录、轨迹、附件都留着：这里没有一句 DELETE。
 */
export async function archiveSession(
  ctx: SessionsContext,
  supervisor: Supervisor,
  caller: Caller,
  projectId: string,
  sessionId: string,
  traceId: string | undefined,
): Promise<ArchiveSessionResult> {
  const session = await loadVisibleSession(ctx, caller, projectId, sessionId);
  if (session === undefined) return { kind: "not_found" };
  if (session.kind === "main") return { kind: "main_session" };
  if (session.kind === "sandbox") return { kind: "sandbox_session" };
  if (session.archivedAt !== null) return { kind: "ok", session };
  await stopLoadedSession(ctx, supervisor, caller, session, traceId);
  const archived = await ctx.deps.db.transaction((tx) =>
    archiveSessionInTx(ctx, tx, session.id, caller.id, traceId),
  );
  // 会话行刚才还在（记录从不删）：事务里读不回来是不变量被破了，不回一个假的 200。
  if (archived === undefined) throw new Error(`会话 ${session.id} 不在了，收不起`);
  // 平台日志留一行（和写入、事件同一个请求号）；事件才是给别的模块看的，日志只给人排障。
  ctx.deps.log.info?.({ sessionId: session.id, projectId, requestId: traceId }, "会话收起了");
  return { kind: "ok", session: archived };
}

/**
 * 事务里的那一段：写 archived_at，发 sessions.session.archived（A-69 同事务）。调用方已经打开了事务——
 * 人收的那条路只为这一件事开事务；废弃沙盒的那条路把它并进自己的记账事务（「同一次请求里把它的会话收起」，A-77）。
 * operator 是事件里的操作者：人是本人；平台调用方是它替的那个人，平台自己做的没有——事件里就不带这个键。
 * 已经收起的原样返回，不写、不发（幂等）。会话行不在了回 undefined、什么都不做：废弃沙盒那头对「会话行不在」
 * 本来就是容错的（不强求），不能因为连带收起让一次废弃永远失败；收起路由那头自己把它当不变量（见上）。
 */
export async function archiveSessionInTx(
  ctx: SessionsContext,
  tx: Tx,
  sessionId: string,
  operator: string | undefined,
  traceId: string | undefined,
): Promise<SessionRow | undefined> {
  const session = await ctx.deps.repo.findSessionById(tx, sessionId);
  if (session === undefined || session.archivedAt !== null) return session;
  const at = ctx.now();
  await ctx.deps.repo.updateSession(tx, session.id, { archivedAt: at });
  await ctx.emit(
    tx,
    SESSION_ARCHIVED,
    session.id,
    {
      sessionId: session.id,
      projectId: session.projectId,
      kind: session.kind,
      name: session.name,
      ...actorIdField(operator),
    },
    traceId,
  );
  return { ...session, archivedAt: at };
}
