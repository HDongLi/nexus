import { actorCanSee, actorIdField, isPlatform, operatorOf, type Actor } from "./actor.ts";
import { MESSAGE_REDACTED, MESSAGE_SENT } from "./events.ts";
import { launchPreparedSession } from "./lifecycle.ts";
import type { AttachmentRow, EntryRow, SessionRow } from "./repo.ts";
import { notifyInspected } from "./notify.ts";
import { TRANSCRIPT_LIMIT_DEFAULT, TRANSCRIPT_LIMIT_MAX } from "./schemas.ts";
import {
  appendStandaloneEntry,
  type Caller,
  type DeliveryItem,
  type SessionsContext,
  type Supervisor,
} from "./shared.ts";
import { join } from "node:path";

/**
 * 发消息与轨迹（设计 04「文件怎么分」）：先落轨迹再投递（A-28）、待投递队列（A-13）、
 * 读轨迹三种取法（A-36）。安检（A-30…A-32）在发送的路上调检查件：拦截 422 什么都不落，
 * 脱敏则只有脱敏版进轨迹、事件、投递和响应——原文哪里都不留。
 */

export type SendMessageResult =
  | {
      kind: "ok";
      entry: EntryRow;
      session: SessionRow;
      /** 安检命中的类型和次数；放行时是空的（A-32 响应里的 inspection.hits）。 */
      hits: Array<{ type: string; count: number }>;
    }
  | { kind: "not_found" }
  /** 会话已经收起：不能再发消息（2026-12-01 T-0065，规格 A-76）。调用方翻成 409。 */
  | { kind: "archived" }
  /** 检查件判了拦截：422，不写轨迹、不投递、不发事件（A-31）。 */
  | { kind: "blocked"; hits: Array<{ type: string; count: number }> }
  /** 附件的编号有不存在或不是这个工程的（A-42）。调用方翻成 400。 */
  | { kind: "attachment_unknown" };

/**
 * 投给代理的附件走命令的结构化字段（2026-11-29 修订，审查 D-01；A-42 的意图不变：代理按路径读文件）。
 * 原先把路径拼进正文的写法（deliveryText）退役了——任何回显正文的助手（假助手如此，真助手引述原话也是常事）
 * 会把服务器路径带回轨迹，A-06（十七条路由的响应不含路径）与 A-74（页面没有服务器路径）就被穿。
 */
function deliveryAttachments(
  attachments: readonly AttachmentRow[],
  dataDir: string,
): Array<{ path: string; name: string; id: string }> {
  return attachments.map((attachment) => ({
    path: join(dataDir, "attachments", `${attachment.id}${attachment.storedExt}`),
    name: attachment.name,
    id: attachment.id,
  }));
}

/**
 * 发一条消息（A-23、A-28…A-32）。会话不在跑的先把它拉起来（拉不起来不影响「已经记下」）；
 * 就绪前的消息进待投递队列，ready 一到按序投。
 *
 * 2026-11-29 第 5 片加盖（设计 05「记法」第 3 条）：收 Actor。平台调用方发的（队列派发、继续）条目的
 * senderId 是它替的人（behalfOf），没有就是空（规格 Q-17：平台自己入队的发送人是空）；拉起的动因是 queue。
 * 人发的照旧：发送人是本人，自动拉起的动因是 message。
 */
export async function sendMessage(
  ctx: SessionsContext,
  supervisor: Supervisor,
  actor: Actor,
  projectId: string,
  sessionId: string,
  input: { text: string; attachmentIds?: string[] | undefined },
  traceId: string | undefined,
): Promise<SendMessageResult> {
  if (!(await actorCanSee(ctx, actor, projectId))) return { kind: "not_found" };
  const session = await ctx.deps.repo.findSessionById(ctx.deps.db, sessionId);
  if (session === undefined || session.projectId !== projectId) return { kind: "not_found" };
  // 已收起的不能再发消息（A-76）：排在别的判断之前——安检、附件、落轨迹都轮不到。
  if (session.archivedAt !== null) return { kind: "archived" };

  // 安检在先（A-30）：进方向，先于写轨迹。拦截 422，什么都不落（A-31）。
  const inspection = ctx.deps.inspect(input.text, "in", projectId);
  if (inspection.verdict === "blocked") return { kind: "blocked", hits: [...inspection.hits] };
  const text = inspection.text;

  // 附件编号要存在且属于这个工程（A-42）。
  const attachmentIds = input.attachmentIds ?? [];
  const attachments =
    attachmentIds.length === 0
      ? []
      : await ctx.deps.repo.findAttachmentsOfProject(ctx.deps.db, projectId, attachmentIds);
  if (attachments.length !== attachmentIds.length) return { kind: "attachment_unknown" };

  // 发消息的人：人是本人，平台是它替的人，平台自己是空。事件里的 actorId 跟着它，没有就缺键。
  const sender = operatorOf(actor);
  const at = ctx.now();
  const written = await ctx.deps.db.transaction(async (tx) => {
    const entry = await ctx.deps.repo.appendEntry(tx, session.id, {
      kind: "user",
      text,
      tool: "",
      callId: "",
      senderId: sender ?? null,
      attachments: attachments.map((attachment) => ({
        id: attachment.id,
        name: attachment.name,
        size: attachment.sizeBytes,
      })),
      at,
      truncated: false,
      // 还没投出去：ready 之后置真（A-13）。对账找「没送达的」全靠这个标记（A-66）。
      delivered: false,
    });
    await ctx.emit(
      tx,
      MESSAGE_SENT,
      session.id,
      {
        sessionId: session.id,
        seq: entry.seq,
        ...actorIdField(sender),
        attachmentCount: attachments.length,
        redacted: inspection.verdict === "redacted",
      },
      traceId,
    );
    // 脱敏的事件和写入同一个事务（A-69）：只有类型和次数出去（A-67、A-68），原文哪里都不去。
    if (inspection.verdict === "redacted" && inspection.hits.length > 0) {
      await ctx.emit(
        tx,
        MESSAGE_REDACTED,
        session.id,
        {
          sessionId: session.id,
          projectId,
          direction: "in",
          hits: [...inspection.hits],
          ...actorIdField(sender),
        },
        traceId,
      );
    }
    const fresh = await ctx.deps.repo.findSessionById(tx, session.id);
    return { entry, session: fresh };
  });
  if (written.entry === undefined || written.session === undefined) {
    throw new Error("消息落了库却读不回来");
  }
  supervisor.publishEntry(session.id, written.entry);
  supervisor.publishStatus(session.id, written.session);
  // 安检的事后问（2026-12-03 T-0095，设计 12 裁决 1 的 A；只增、可省的回调）：事务提交、推流之后，投递之前叫一声，不等待。
  // 带的是落库的那一份文本（脱敏后的，或原文）和检查件的命中——回调那一头据此定问不问模型层（IN-23）。
  notifyInspected(ctx.deps, {
    sessionId: session.id,
    projectId,
    seq: written.entry.seq,
    text,
    hits: [...inspection.hits],
    traceId,
  });

  // 投递在提交之后（A-28）：进程不在跑的先拉起来，就绪的立即投，就绪前的进队列。
  // 正文只带人的话；附件在命令的结构化字段里（2026-11-29，审查 D-01）。
  // 写成哪一行由进程的适配器在投的那一刻翻（2026-12-02 T-0068）：这里只给平台的命令。
  const item: DeliveryItem = {
    seq: written.entry.seq,
    command: {
      type: "message",
      text,
      attachments: deliveryAttachments(attachments, ctx.deps.dataDir),
    },
  };
  if (supervisor.isLive(session.id)) {
    // 在跑（含拉起中）：就绪的立即投；没就绪的进队列，ready 一到按序投（A-13）。
    if (!(await supervisor.deliverNow(session.id, item))) {
      supervisor.enqueueDelivery(session.id, item);
    }
    return {
      kind: "ok",
      entry: written.entry,
      session: written.session,
      hits: [...inspection.hits],
    };
  }
  // 不在跑：先拉起来（A-23）。踢不起来不影响 201：轨迹里跟一条没送达。
  const outcome = await launchPreparedSession(
    ctx,
    supervisor,
    written.session,
    // 平台发的（队列派发、继续）动因是 queue；人发的自动拉起是 message。
    isPlatform(actor) ? "queue" : "message",
    sender,
    traceId,
  );
  if (outcome === "launched") {
    // 拉起来了，把这条排进新进程的就绪前队列，ready 一到按序投。
    supervisor.enqueueDelivery(session.id, item);
  }
  if (outcome !== "launched" && outcome !== "already") {
    const reason = outcome === "unavailable" ? "这个会话的助手现在用不了。" : "代理没有拉起来。";
    await appendStandaloneEntry(ctx.deps, session.id, {
      kind: "system",
      text: `第 ${String(written.entry.seq)} 条消息没有送达：${reason}`,
      tool: "",
      callId: "",
      senderId: null,
      attachments: [],
      at: ctx.now(),
      truncated: false,
      delivered: true,
    });
  }
  return { kind: "ok", entry: written.entry, session: written.session, hits: [...inspection.hits] };
}

export interface TranscriptPage {
  entries: EntryRow[];
  lastSeq: number;
  hasMore: boolean;
}

/**
 * 读轨迹的三种取法（A-36）：after 之后的（旧的在前）、before 之前的最新若干条（旧的在前）、
 * 不给的回最新的若干条。limit 缺省 100、最大 500。hasMore 说明还有没有更早或更晚的。只读库。
 */
export async function readTranscript(
  ctx: SessionsContext,
  caller: Caller,
  projectId: string,
  sessionId: string,
  query: { after?: number | undefined; before?: number | undefined; limit?: number | undefined },
): Promise<TranscriptPage | undefined> {
  if (!(await ctx.deps.canSeeProject(caller, projectId))) return undefined;
  const session = await ctx.deps.repo.findSessionById(ctx.deps.db, sessionId);
  if (session === undefined || session.projectId !== projectId) return undefined;
  const limit = Math.min(
    Math.max(query.limit ?? TRANSCRIPT_LIMIT_DEFAULT, 1),
    TRANSCRIPT_LIMIT_MAX,
  );
  // 多取一条当探针：hasMore 照实说，多出的那条不回。
  const probe = limit + 1;
  let rows: EntryRow[];
  if (query.after !== undefined) {
    rows = await ctx.deps.repo.entriesAfter(ctx.deps.db, sessionId, query.after, probe);
  } else if (query.before !== undefined) {
    rows = (
      await ctx.deps.repo.entriesBefore(ctx.deps.db, sessionId, query.before, probe)
    ).reverse();
  } else {
    rows = (await ctx.deps.repo.entriesLatest(ctx.deps.db, sessionId, probe)).reverse();
  }
  // after 模式多取的那一条在最前面（升序）；before 和 latest 模式多取的在最前面（反转后升序的最旧一条）。
  // hasMore 为真时把这条探针去掉：after 掐头，before/latest 去尾边的最旧一条，回的都是最新的那段窗口。
  const hasMore = rows.length > limit;
  const entries = hasMore && query.after === undefined ? rows.slice(1) : rows.slice(0, limit);
  return { entries, lastSeq: session.lastSeq, hasMore };
}
