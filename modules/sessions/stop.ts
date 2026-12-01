import { stopRequestOf, type Actor } from "./actor.ts";
import { loadVisibleSession, type SessionResult } from "./lifecycle.ts";
import type { SessionRow } from "./repo.ts";
import type { SessionsContext, Supervisor } from "./shared.ts";

/**
 * 停止（规格 A-17）：请代理退出，立即回 200；宽限强杀序列在监管器的后台走完。没在跑的什么都不做。
 * 2026-11-29 第 5 片加盖：收 Actor，三种请法（人、平台替人、平台自己）都在 stopRequestOf 里。
 *
 * 2026-12-01 T-0065 从 lifecycle.ts 原样搬出，并拆成两段：读会话那一段（stopSession，停止路由用）和
 * 「会话已经在手上」那一段（stopLoadedSession）。收起（archive.ts，规格 A-75）要先走停止这同一条路——
 * 「和在跑的会话点停止是同一条路、退出原因按人停的记」靠共用这一段代码成立，不靠两处各写一遍。
 * 搬家的唯一原因是 lifecycle.ts 贴着铁律 8 的行数上限；停止的行为一个字节没变。
 */
export async function stopLoadedSession(
  ctx: SessionsContext,
  supervisor: Supervisor,
  actor: Actor,
  session: SessionRow,
  traceId: string | undefined,
): Promise<SessionRow> {
  const stop = stopRequestOf(session.id, actor, traceId);
  const live = supervisor.requestStop(stop);
  if (!live) return session;
  // 状态先落库：响应里的会话就是 stopped（规格 A-01 的表），退出码等进程真的死了再补。
  await ctx.deps.repo.updateSession(ctx.deps.db, session.id, {
    status: "stopped",
    lastExitAt: ctx.now(),
    lastExitReason: stop.reason,
  });
  const updated = await ctx.deps.repo.findSessionById(ctx.deps.db, session.id);
  return updated ?? session;
}

/** 停止路由的用例：看不见、不存在、不属于这个工程，都是同一个 404（A-05、A-37）。 */
export async function stopSession(
  ctx: SessionsContext,
  supervisor: Supervisor,
  actor: Actor,
  projectId: string,
  sessionId: string,
  traceId: string | undefined,
): Promise<SessionResult> {
  const session = await loadVisibleSession(ctx, actor, projectId, sessionId);
  if (session === undefined) return { kind: "not_found" };
  return { kind: "ok", session: await stopLoadedSession(ctx, supervisor, actor, session, traceId) };
}
