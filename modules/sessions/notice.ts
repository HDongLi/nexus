import type { PlatformCaller } from "./actor.ts";
import {
  appendStandaloneEntry,
  truncateForEntry,
  type SessionsContext,
  type Supervisor,
} from "./shared.ts";

/**
 * 给一个会话追加一条系统条目（规格 IN-37，2026-12-03 T-0095，设计 12「对会话模块的只增」的第一个；只增）。
 * 挂在会话模块的门面上、不挂路由：调用方是「平台自己」那个没有账号的调用者（`PlatformCaller`，同 Q-51）——
 * 第一个参数的类型就是它，人拿着 Caller 传进来，类型检查就过不去；请求体是 JSON，符号进不来，HTTP 面上造不出它。
 * 安检这一片用它给判了疑似的那条会话落一句提示（IN-25）。
 *
 * 做什么：会话在，就写一条 kind 是 system 的轨迹条目（senderId 空、tool、callId 空、delivered 真——同 A-21 那条），
 * 序号接着排（appendEntry 原子发号，A-33），经 supervisor.publishEntry 推给开着的那条实时流；
 * 不改会话的状态，不发会话模块的事件（提示自己的事件是安检那一片的）。会话不在，什么都不写，回 missing；
 * 文本是空白的也回 missing。文本超过 32000 个码点的照 A-35 截断并打标记（复用 truncateForEntry，不另立规则）。
 * 已收起的会话照写：这条说的是已经发出去的那条消息，收起不删轨迹。
 * 自己的小事务：不进调用方的事务（铁律 7），和既有的 appendStandaloneEntry 同一个开法。
 */
export type AppendNoticeResult = { kind: "appended"; seq: number } | { kind: "missing" };

export async function appendSystemEntry(
  ctx: SessionsContext,
  supervisor: Supervisor,
  _actor: PlatformCaller,
  sessionId: string,
  text: string,
): Promise<AppendNoticeResult> {
  if (text.trim() === "") return { kind: "missing" };
  const session = await ctx.deps.repo.findSessionById(ctx.deps.db, sessionId);
  if (session === undefined) return { kind: "missing" };
  const cut = truncateForEntry(text);
  const entry = await appendStandaloneEntry(ctx.deps, sessionId, {
    kind: "system",
    text: cut.text,
    tool: "",
    callId: "",
    senderId: null,
    attachments: [],
    at: ctx.now(),
    truncated: cut.truncated,
    delivered: true,
  });
  supervisor.publishEntry(sessionId, entry);
  return { kind: "appended", seq: entry.seq };
}
