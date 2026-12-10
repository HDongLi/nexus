import { isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import type { InspectionHit } from "@nexus/sessions";
import { TASK_ENQUEUED } from "./events.ts";
import type { NewTask, TaskRow } from "./repo.ts";
import {
  API_SOURCE,
  DEDUPE_MAX_CODEPOINTS,
  SOURCE_PATTERN,
  TASK_TEXT_MAX_CODEPOINTS,
  hasNul,
  prioritySchema,
  trimmedLength,
} from "./schemas.ts";
import type { QueueContext } from "./shared.ts";

/**
 * 入队的两扇门共用的那一段（设计 05「入队的两扇门」，规格 Q-07 到 Q-12）。
 * 两扇门都做同样三件事（2026-11-29 设计定下）：过检查件（方向是进；拦截就什么都不落）、
 * 去首尾空白后按码点数长度、判重。内部那扇也过检查件：事件摘要、意见分拣出来的文字也是人贴进去的，
 * 不过的话要到派发时才被会话模块拦下，白占三次派发。
 * 判重和写入一个事务（规格 Q-12）：直接插，撞上唯一索引沿着 cause 链认出来，回已有的那条。
 * 应用层不先查，完整性交给库（ADR 0006 决定 4）。
 */

export interface EnqueueCore {
  projectId: string;
  /** 原样收；去掉首尾空白后保存，不截、不改（规格 Q-08）。 */
  text: string;
  priority: string;
  /** 经路由的是 api；平台内别的模块是它的模块名（规格 Q-10）。 */
  source: string;
  dedupeKey?: string | undefined;
  /** 关联的同工程讨论会话编号（2026-12-10 T-0113 §4）。 */
  sourceSessionId?: string | undefined;
  /** 触发人：有人就给；平台自己触发的没有。 */
  createdById?: string | null | undefined;
  /** 该请求的请求号；平台内那扇门没有。 */
  traceId?: string | undefined;
}

export type EnqueueOutcome =
  | { kind: "created"; task: TaskRow; hits: InspectionHit[] }
  /** 判重命中（规格 Q-12）：回已有的那条，没写库、没发事件。 */
  | { kind: "existing"; task: TaskRow }
  /** 检查件判了拦截（规格 Q-09）：什么都不落。 */
  | { kind: "blocked"; hits: InspectionHit[] };

/** 平台内那扇门的入参不合（规格 Q-10、Q-11）：拒绝，任务数不变。 */
export type EnqueueResult = EnqueueOutcome | { kind: "invalid"; reason: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-9][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** 平台内那扇门的校验：路由那一扇的形状由 zod 先把关，这里再核一遍两扇门共用的三条规矩。 */
export function validateEnqueue(input: EnqueueCore): string | undefined {
  if (!prioritySchema.safeParse(input.priority).success) {
    return "优先级必须是 low、normal、high 之一";
  }
  if (input.source === API_SOURCE || !SOURCE_PATTERN.test(input.source)) {
    return "来源要是模块名（小写字母、数字、短横线），不能自称 api";
  }
  if (hasNul(input.text)) {
    return "任务说明不能含空字符";
  }
  const length = trimmedLength(input.text);
  if (length < 1 || length > TASK_TEXT_MAX_CODEPOINTS) {
    return `任务说明要在 1 到 ${String(TASK_TEXT_MAX_CODEPOINTS)} 个码点之间`;
  }
  if (input.dedupeKey !== undefined) {
    if (hasNul(input.dedupeKey)) {
      return "判重键不能含空字符";
    }
    const size = [...input.dedupeKey].length;
    if (size < 1 || size > DEDUPE_MAX_CODEPOINTS) {
      return `判重键要在 1 到 ${String(DEDUPE_MAX_CODEPOINTS)} 个码点之间`;
    }
  }
  if (input.createdById !== undefined && input.createdById !== null) {
    if (!UUID_PATTERN.test(input.createdById)) return "触发人要是账号的编号";
  }
  if (input.sourceSessionId !== undefined && !UUID_PATTERN.test(input.sourceSessionId)) {
    return "关联讨论会话要是会话的编号";
  }
  return undefined;
}

export async function enqueueCore(ctx: QueueContext, input: EnqueueCore): Promise<EnqueueOutcome> {
  const { db, repo } = ctx.deps;
  // 检查件只过这一遍（规格 Q-09）：脱敏则库里的、发给代理的、页面显示的都是脱敏版。
  const inspection = ctx.deps.inspect(input.text.trim(), "in", input.projectId);
  if (inspection.verdict === "blocked") return { kind: "blocked", hits: [...inspection.hits] };
  const dedupeKey = input.dedupeKey ?? null;
  const createdById = input.createdById ?? null;
  // 入队次序 enqueueSeq 不在这里给：库在插入那一刻发号（2026-12-03 T-0044，审查 D-07），同一毫秒里的先后靠它。
  const row: NewTask = {
    id: randomUUID(),
    projectId: input.projectId,
    text: inspection.text,
    priority: input.priority,
    pinnedAt: null,
    status: "queued",
    reason: "",
    createdById,
    source: input.source,
    dedupeKey,
    attempt: 1,
    sandboxId: null,
    mergeCommit: null,
    createdAt: ctx.now(),
    dispatchedAt: null,
    finishedAt: null,
    dispatchStartedAt: null,
    dispatchFailures: 0,
    idleSince: null,
    receiptSeq: 0,
    conflictRounds: 0,
    mergeFailures: 0,
    waitingSeq: null,
    disposeSandboxId: null,
    disposedAt: null,
    sourceSessionId: input.sourceSessionId ?? null,
  };
  // 至多插两回（2026-11-30 T-0041，审查 D-14）：撞了却读不到赢家，是它在这几毫秒里恰好收场了（索引只认在途的），
  // 再插一回就成；再撞说明又来了一个赢家，照旧回它；还读不到才是真出了别的事，原样抛。
  for (let attempt = 1; ; attempt += 1) {
    try {
      const task = await db.transaction(async (tx) => {
        const inserted = await repo.insert(tx, row);
        await ctx.emit(
          tx,
          TASK_ENQUEUED,
          inserted.id,
          {
            taskId: inserted.id,
            projectId: input.projectId,
            priority: input.priority,
            attempt: 1,
            source: input.source,
            dedupeKey: dedupeKey ?? "",
            // 人入的带入队的人；平台自己入队的不带这个键（规格 Q-53 的事件表）。
            ...(createdById === null ? {} : { actorId: createdById }),
          },
          input.traceId,
        );
        return inserted;
      });
      return { kind: "created", task, hits: [...inspection.hits] };
    } catch (err: unknown) {
      // 撞上判重的唯一索引：事务已经回滚（事件也没发），回赢家的那条（规格 Q-12）。
      if (dedupeKey === null || !isUniqueViolation(err)) throw err;
      const existing = await repo.findOpenByDedupeKey(db, input.projectId, dedupeKey);
      if (existing !== undefined) return { kind: "existing", task: existing };
      if (attempt >= 2) throw err;
    }
  }
}
