import type { AttachmentRow, EntryRow, ReceiptRow, SandboxRow, SessionRow } from "./repo.ts";
import type { SandboxState } from "./schemas.ts";

/**
 * 记录怎么回给调用方（设计 04「契约」的形状表）。拆出这个文件只因为铁律 8 的行数上限：
 * 出口的装配在 index.ts，视图的逐键映射在这里。
 * 时间一律转成带时区的 ISO 8601；里面没有服务器上的路径（A-06）。
 */

/**
 * 沙盒回给调用方的一条：库里的行加现场算出来的四个字段（A-48：ahead、behind、dirty、state 不存库）。
 * 观察在 sandboxes.ts 里做（那里管 git），这里只管逐键映射。
 */
export interface SandboxView {
  row: SandboxRow;
  state: SandboxState;
  ahead: number | null;
  behind: number | null;
  dirty: boolean;
}

/** Session 恰好十四个键（规格「路由与总则」；archivedAt 是 2026-12-01 加的第十四个，A-75）。 */
export function toSession(row: SessionRow) {
  return {
    id: row.id,
    projectId: row.projectId,
    kind: row.kind as "main" | "chat" | "sandbox",
    name: row.name,
    assistant: row.assistant,
    sandboxId: row.sandboxId ?? "",
    status: row.status as "stopped" | "starting" | "running",
    working: row.working,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    lastActivityAt: row.lastActivityAt.toISOString(),
    lastSeq: row.lastSeq,
    lastExit:
      row.lastExitAt === null
        ? null
        : {
            at: row.lastExitAt.toISOString(),
            code: row.lastExitCode,
            reason: (row.lastExitReason ?? "exited") as
              | "person"
              | "platform"
              | "platform_restart"
              | "start_timeout"
              | "exited",
          },
    // 收起的时刻；没收起是空串（规格：没有的时间是空串，同沙盒的记法）。
    archivedAt: row.archivedAt === null ? "" : row.archivedAt.toISOString(),
  };
}

/** Entry 恰好九个键。attachments 的 jsonb 已是 {id,name,size} 的数组（repo.ts 的写入方保证）。 */
export function toEntry(row: EntryRow) {
  return {
    seq: row.seq,
    kind: row.kind as "user" | "assistant" | "thinking" | "tool_call" | "tool_result" | "system",
    text: row.text,
    tool: row.tool,
    callId: row.callId,
    senderId: row.senderId,
    attachments: row.attachments as Array<{ id: string; name: string; size: number }>,
    at: row.at.toISOString(),
    truncated: row.truncated,
  };
}

/** Attachment 恰好四个键，没有路径（A-39 的契约测试盯它）。 */
export function toAttachment(row: AttachmentRow) {
  return {
    id: row.id,
    name: row.name,
    size: row.sizeBytes,
    kind: row.kind as "image" | "file",
  };
}

/** Receipt 十一个键。沙盒会话之外 sandboxId 是空（本实现定下：A-61 没写，模块卡有记）。 */
export function toReceipt(row: ReceiptRow) {
  return {
    seq: row.seq,
    sessionId: row.sessionId,
    projectId: row.projectId,
    sandboxId: row.sandboxId,
    audience: row.audience as "user" | "platform",
    status: row.status as "done" | "blocked" | "failed",
    report: row.report,
    asks: row.asks as Array<{ title: string; options: string[]; key: string }>,
    emits: row.emits as Array<{ type: string; object: string; summary: string }>,
    text: row.text,
    at: row.at.toISOString(),
  };
}

/** Sandbox 十五个键。时间还没有就是空（规格「路由与总则」）。 */
export function toSandbox(view: SandboxView) {
  const row = view.row;
  return {
    id: row.id,
    projectId: row.projectId,
    task: row.task,
    branch: row.branch,
    sessionId: row.sessionId,
    state: view.state,
    ahead: view.ahead,
    behind: view.behind,
    dirty: view.dirty,
    baseCommit: row.baseCommit,
    mergeCommit: row.mergeCommit,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    mergedAt: row.mergedAt === null ? null : row.mergedAt.toISOString(),
    lastConflictAt: row.lastConflictAt === null ? null : row.lastConflictAt.toISOString(),
  };
}
