import { appendFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { JOB_QUEUED } from "./events.ts";
import type { JobRow } from "./schema.ts";
import {
  ensureSessionData,
  moveIntoJobDir,
  newSessionId,
  removeJobDir,
  removeSessionDir,
  sessionDataFile,
  sizeOf,
} from "./staging.ts";
import { errorFacts } from "./sentences.ts";
import { sweepSessions } from "./sweeper.ts";
import type { Caller, DataJobsContext } from "./shared.ts";

/**
 * 分片会话的五个动作和会话内的一次一片（设计 09「分片会话」，2026-12-03 T-0089；规格 DJ-12、DJ-14 到 DJ-21）。
 * 盘上的数据文件是真相（已收多少字节 stat 它），表里只记工程、文件名、申报长度和两个时刻。
 * 同一个会话同一时刻只收一片：进程内每个会话一条互斥链，拿到才看盘上字节数（规格 DJ-17）。
 * 探测、追加、收口、放弃都先问调用者看不看得见这个会话的工程（规格 DJ-58、DJ-59：提、看、取、取消、重试问同一个判据，
 * 续传也不例外）：只问 canSeeProject 一处，看不见回 forbidden，由处理函数翻成 403。
 */

export type SessionNotFound = { kind: "not_found" };
/** 会话在，调用者看不看得见它的工程（规格 DJ-58）。 */
export type SessionForbidden = { kind: "forbidden" };

export async function begin(
  ctx: DataJobsContext,
  caller: Caller,
  input: { projectId: string; filename: string; declaredBytes: number },
): Promise<string> {
  const { db, repo, stagingRoot } = ctx.deps;
  const sid = newSessionId();
  const at = ctx.now();
  await repo.insertSession(db, {
    id: sid,
    projectId: input.projectId,
    filename: input.filename,
    declaredBytes: input.declaredBytes,
    createdById: caller.id,
    createdAt: at,
    lastActiveAt: at,
  });
  await ensureSessionData(stagingRoot, sid);
  // 开新会话时顺带清扫过期会话（规格 DJ-12、DJ-21）。
  await sweepSessions(ctx);
  return sid;
}

/** 探测：数据文件当前的字节数。会话行不在（过期、已收口、没开过）一律 not_found。 */
export async function probe(
  ctx: DataJobsContext,
  caller: Caller,
  sid: string,
): Promise<number | SessionNotFound | SessionForbidden> {
  const { db, repo, stagingRoot } = ctx.deps;
  const row = await repo.sessionById(db, sid);
  if (row === undefined) return { kind: "not_found" };
  if (!(await ctx.deps.canSeeProject(caller, row.projectId))) return { kind: "forbidden" };
  await repo.touchSession(db, sid, ctx.now());
  return (await sizeOf(sessionDataFile(stagingRoot, sid))) ?? 0;
}

export type AppendResult =
  | SessionNotFound
  | SessionForbidden
  /** 追加了：size 是累计字节数。 */
  | { kind: "ok"; size: number }
  /** 盘上字节数和 offset 不等：回探续传（规格 DJ-15）。 */
  | { kind: "mismatch"; onDisk: number }
  /** 一片超过上限，一个字节都没落盘（规格 DJ-16）。 */
  | { kind: "too_large" }
  /** 读的途中流断了：落了多少算多少（规格 DJ-15 的「追加时流中断」）。 */
  | { kind: "broken"; size: number };

/**
 * 一片超过上限时顺手排空的字节余量（2026-12-06 T-0112）：超过 chunkMaxBytes 后立刻释放内存、绝不落盘，
 * 在此余量内把尾字节边读边丢，让客户端和反向代理稳定拿到 413 失败体而不是连接重置；超过余量即断。
 */
const OVERSIZE_DRAIN_HEADROOM = 1024 * 1024;

/**
 * 追加一片（规格 DJ-15 到 DJ-17）：拿到这条会话的互斥链才看盘；片先读进内存再追加，超过上限不落盘。
 */
export function append(
  ctx: DataJobsContext,
  caller: Caller,
  sid: string,
  offset: number,
  body: ReadableStream<Uint8Array> | null,
): Promise<AppendResult> {
  return exclusive(sid, async () => {
    const { db, repo, stagingRoot, tuning } = ctx.deps;
    const row = await repo.sessionById(db, sid);
    if (row === undefined) return { kind: "not_found" } as const;
    if (!(await ctx.deps.canSeeProject(caller, row.projectId)))
      return { kind: "forbidden" } as const;
    await repo.touchSession(db, sid, ctx.now());
    const path = sessionDataFile(stagingRoot, sid);
    const onDisk = (await sizeOf(path)) ?? 0;
    if (onDisk !== offset) return { kind: "mismatch", onDisk } as const;
    const parts: Uint8Array[] = [];
    let total = 0;
    let oversized = false;
    let broken = false;
    const drainCap = tuning.chunkMaxBytes + OVERSIZE_DRAIN_HEADROOM;
    try {
      if (body !== null) {
        for await (const chunk of body) {
          total += chunk.byteLength;
          if (!oversized) {
            if (total > tuning.chunkMaxBytes) {
              oversized = true;
              parts.length = 0;
            } else {
              parts.push(chunk);
            }
          }
          if (oversized && total > drainCap) break;
        }
      }
    } catch {
      broken = true;
    }
    if (oversized) return { kind: "too_large" } as const;
    if (total > 0) await appendFile(path, concat(parts, total));
    if (broken) return { kind: "broken", size: onDisk + total } as const;
    return { kind: "ok", size: onDisk + total } as const;
  });
}

export type FinishResult =
  | SessionNotFound
  | SessionForbidden
  | { kind: "ok"; job: JobRow }
  /** 尺寸对不上，会话留着可以续传补齐后再收口（规格 DJ-18）。 */
  | { kind: "mismatch"; onDisk: number; declared: number }
  | { kind: "empty" }
  | { kind: "no_file" }
  /** 改名没成：这个文件名在暂存盘上存不下（平台的文件系统）。会话和数据文件都还在，由处理函数翻成 400（2026-12-03 审查 D-06）。 */
  | { kind: "move_failed" };

/**
 * 收口（规格 DJ-18、DJ-19）：对账 → 建工单目录 → 一次改名把 data 挪过去 → 插一行排队的工单（事务里发 queued、删会话行）。
 * 改名在先、插行在后：改名没成回 move_failed（会话留着，客户端可以放弃）；插行失败就删掉刚建的目录、往上抛（回 500），客户端重开会话。
 */
export function finish(
  ctx: DataJobsContext,
  caller: Caller,
  sid: string,
  size: number | undefined,
  traceId: string,
): Promise<FinishResult> {
  return exclusive(sid, async () => {
    const { db, repo, stagingRoot } = ctx.deps;
    const row = await repo.sessionById(db, sid);
    if (row === undefined) return { kind: "not_found" } as const;
    if (!(await ctx.deps.canSeeProject(caller, row.projectId)))
      return { kind: "forbidden" } as const;
    await repo.touchSession(db, sid, ctx.now());
    const onDisk = await sizeOf(sessionDataFile(stagingRoot, sid));
    if (onDisk === undefined) return { kind: "no_file" } as const;
    const declared = size ?? row.declaredBytes;
    if (declared > 0 && onDisk !== declared) {
      return { kind: "mismatch", onDisk, declared } as const;
    }
    if (onDisk === 0) return { kind: "empty" } as const;
    const jobId = randomUUID();
    try {
      await moveIntoJobDir(stagingRoot, sid, jobId, row.filename);
    } catch (err: unknown) {
      // 改名没成多半是文件名在这台平台的暂存盘上存不下（净化已按字节截断，剩下的限制是文件系统自己的）：回 400、会话留着，
      // 不回 500、不把会话卡在半截（2026-12-03 审查 D-06）。数据文件没动过，放弃或换名重传都在客户端手里。
      // 日志里只记 code、syscall、类名：原始错误的消息、路径、调用栈里都是暂存根下的位置（2026-12-04 审查复核新出的问题 2）。
      ctx.deps.log.warn(
        { ...errorFacts(err), sessionId: sid },
        "收口时把数据文件挪进工单目录没有成",
      );
      await removeJobDir(stagingRoot, jobId);
      return { kind: "move_failed" } as const;
    }
    try {
      const job = await db.transaction(async (tx) => {
        const inserted = await repo.insert(tx, {
          id: jobId,
          projectId: row.projectId,
          kind: "ingest",
          filename: row.filename,
          status: "queued",
          size: onDisk,
          declaredBytes: declared,
          createdById: caller.id,
          createdAt: ctx.now(),
        });
        await ctx.emit(
          tx,
          JOB_QUEUED,
          inserted.id,
          {
            dataJobId: inserted.id,
            projectId: inserted.projectId,
            kind: inserted.kind,
            filename: inserted.filename,
            attempt: inserted.attempt,
            actorId: caller.id,
          },
          traceId,
        );
        await repo.deleteSession(tx, sid);
        return inserted;
      });
      await removeSessionDir(stagingRoot, sid);
      ctx.wake();
      return { kind: "ok", job } as const;
    } catch (err: unknown) {
      await removeJobDir(stagingRoot, jobId);
      throw err;
    }
  });
}

/** 放弃（规格 DJ-20）：立即删掉它的数据文件和登记，不等清扫。回 forbidden 是会话在、调用者看不见它的工程。 */
export async function abort(
  ctx: DataJobsContext,
  caller: Caller,
  sid: string,
): Promise<boolean | SessionForbidden> {
  return exclusive(sid, async () => {
    const { db, repo, stagingRoot } = ctx.deps;
    const row = await repo.sessionById(db, sid);
    if (row === undefined) return false;
    if (!(await ctx.deps.canSeeProject(caller, row.projectId)))
      return { kind: "forbidden" } as const;
    await repo.deleteSession(db, sid);
    await removeSessionDir(stagingRoot, sid);
    return true;
  });
}

/** 每个会话一条互斥链：同一会话的动作一个接一个，前一个抛了也不挡后面的。 */
const chains = new Map<string, Promise<unknown>>();

function exclusive<T>(sid: string, work: () => Promise<T>): Promise<T> {
  const previous = chains.get(sid) ?? Promise.resolve();
  const run = previous.then(work, work);
  const tracked = run
    .catch(() => undefined)
    .finally(() => {
      if (chains.get(sid) === tracked) chains.delete(sid);
    });
  chains.set(sid, tracked);
  return run;
}

function concat(parts: readonly Uint8Array[], total: number): Buffer {
  const out = Buffer.alloc(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
