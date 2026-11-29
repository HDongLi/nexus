import { isUniqueViolation } from "@nexus/db";
import type { Tx } from "@nexus/db";
import { DEFAULT_BRANCH } from "@nexus/projects";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { SESSION_CREATED } from "./events.ts";
import type { SessionRow } from "./repo.ts";
import { actorCanSee, actorIdField, stopRequestOf, type Actor } from "./actor.ts";
import {
  appendStandaloneEntry,
  findAssistant,
  sandboxWorktreeDir,
  type LaunchCause,
  type NewSessionRow,
  STOP_GRACE_MS,
  type Caller,
  type SessionsContext,
  type Supervisor,
} from "./shared.ts";
import { isAssistantAvailable } from "./overview.ts";

/**
 * 会话的一生（设计 04「文件怎么分」）：建（主会话唯一约束、并发只成一个）、启动（幂等、超时）、停止、
 * 打断、重置、续接（规格 A-10…A-23）。业务规则只住在这里；SQL 在 repo.ts，登记与收尾在 supervisor.ts。
 */

export type CreateSessionResult =
  | { kind: "ok"; session: SessionRow }
  | { kind: "existing"; session: SessionRow }
  | { kind: "not_found" }
  | { kind: "name_taken" }
  | { kind: "assistant_unknown" };

export type StartSessionResult =
  | { kind: "ok"; session: SessionRow }
  | { kind: "not_found" }
  | { kind: "assistant_unavailable" }
  | { kind: "quota_exceeded" }
  /** 沙盒已经合入或废弃：终点，会话不能再启动（A-54）。 */
  | { kind: "sandbox_closed" }
  | { kind: "start_failed" };

export type SessionResult = { kind: "ok"; session: SessionRow } | { kind: "not_found" };

/** 看不见的工程和不存在的编号回同一个 404（A-05），会话不属于这个工程也一样（A-37 的同一条）。 */
async function loadVisibleSession(
  ctx: SessionsContext,
  actor: Actor,
  projectId: string,
  sessionId: string,
): Promise<SessionRow | undefined> {
  if (!(await actorCanSee(ctx, actor, projectId))) return undefined;
  const session = await ctx.deps.repo.findSessionById(ctx.deps.db, sessionId);
  if (session === undefined || session.projectId !== projectId) return undefined;
  return session;
}

/**
 * 建一个会话行（事务里发 SESSION_CREATED，A-69）。沙盒建会话走 `insertSessionInTx` 跟沙盒行同一事务
 * （嵌套的 db.transaction 在单连接的库上互等，会把建沙盒整条路由吊死，2026-11-29 实弹）；
 * 事务外来的调用走本函数开自己的事务。
 */
export async function insertSession(
  ctx: SessionsContext,
  row: NewSessionRow,
  traceId: string | undefined,
): Promise<SessionRow> {
  return ctx.deps.db.transaction((tx) => insertSessionInTx(ctx, tx, row, traceId));
}

/** insertSession 的内半边：调用方已在一个事务里（建沙盒的路）。 */
export async function insertSessionInTx(
  ctx: SessionsContext,
  tx: Tx,
  row: NewSessionRow,
  traceId: string | undefined,
  /** 事件里的操作者，缺省是创建人；2026-11-29 第 5 片加盖：平台替人建的沙盒会话创建人是空、操作者是它替的人。 */
  operator: string | null | undefined = row.createdById,
): Promise<SessionRow> {
  const at = ctx.now();
  const session = await ctx.deps.repo.insertSession(tx, {
    ...row,
    status: "stopped",
    working: false,
    createdById: row.createdById ?? null,
    contextId: randomUUID(),
    createdAt: at,
    lastActivityAt: at,
    lastSeq: 0,
  });
  await ctx.emit(
    tx,
    SESSION_CREATED,
    session.id,
    {
      sessionId: session.id,
      projectId: row.projectId,
      kind: row.kind,
      name: row.name,
      ...actorIdField(operator),
    },
    traceId,
  );
  return session;
}

export async function createSession(
  ctx: SessionsContext,
  caller: Caller,
  projectId: string,
  input: { kind: "main" | "chat"; name?: string | undefined; assistant?: string | undefined },
  traceId: string | undefined,
): Promise<CreateSessionResult> {
  if (!(await ctx.deps.canSeeProject(caller, projectId))) return { kind: "not_found" };
  // 助手编号要认得：建会话还不用它，选错了号码到启动那天才炸，不如现在就说不合（设计：选的只有助手编号）。
  if (
    input.assistant !== undefined &&
    !ctx.deps.assistants.some((assistant) => assistant.id === input.assistant)
  ) {
    return { kind: "assistant_unknown" };
  }
  const assistantId = input.assistant ?? ctx.deps.assistants[0]?.id ?? "";

  if (input.kind === "main") {
    const existing = await ctx.deps.repo.findMainSession(ctx.deps.db, projectId);
    if (existing !== undefined) return { kind: "existing", session: existing };
    try {
      const session = await insertSession(
        ctx,
        {
          id: randomUUID(),
          projectId,
          kind: "main",
          name: "",
          assistant: assistantId,
          createdById: caller.id,
        },
        traceId,
      );
      return { kind: "ok", session };
    } catch (err) {
      // 并发取主会话：唯一索引只放一个进来，输家回已有的（A-10）。认唯一约束，沿着 cause 链找。
      if (!isUniqueViolation(err)) throw err;
      const winner = await ctx.deps.repo.findMainSession(ctx.deps.db, projectId);
      if (winner === undefined) throw err;
      return { kind: "existing", session: winner };
    }
  }

  const name = input.name ?? "";
  const existing = await ctx.deps.repo.findChatByName(ctx.deps.db, projectId, name);
  if (existing !== undefined) return { kind: "name_taken" };
  try {
    const session = await insertSession(
      ctx,
      {
        id: randomUUID(),
        projectId,
        kind: "chat",
        name,
        assistant: assistantId,
        createdById: caller.id,
      },
      traceId,
    );
    return { kind: "ok", session };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return { kind: "name_taken" };
  }
}

/** 平台写的系统条目的公共形状（重置、打断两处用；reconcile.ts 另有一份同款）。 */
function systemEntry(ctx: SessionsContext, text: string) {
  return {
    kind: "system" as const,
    text,
    tool: "",
    callId: "",
    senderId: null,
    attachments: [],
    at: ctx.now(),
    truncated: false,
    delivered: true,
  };
}

/** 沙盒会话所属的沙盒行（A-54 的 closed 判定与工作目录都靠它；查询收在一处）。 */
async function sandboxOf(ctx: SessionsContext, session: SessionRow) {
  return session.sandboxId === null
    ? undefined
    : await ctx.deps.repo.findSandboxById(ctx.deps.db, session.sandboxId);
}

/**
 * 把一个已过闸的会话踢起来：解出助手、验可用、抽检出、登记进程。启动、发消息自动拉起（A-23）、
 * 冲突派单（A-52）走同一条路；沙盒已收场的回 "closed"（A-54 终点），调用方各自翻话。
 * 2026-11-29 第 5 片加盖：动因加 queue（队列以平台调用方建沙盒、发消息带起的）；操作者可以没有。
 */
export async function launchPreparedSession(
  ctx: SessionsContext,
  supervisor: Supervisor,
  session: SessionRow,
  cause: LaunchCause,
  actorId: string | undefined,
  traceId: string | undefined,
): Promise<"launched" | "already" | "unavailable" | "closed" | "failed"> {
  // 沙盒会话先问它所属沙盒的死活（A-54）：已合入或废弃的是终点，进程不再起。
  if (session.kind === "sandbox") {
    const box = await sandboxOf(ctx, session);
    if (box === undefined || box.mergedAt !== null || box.discardedAt !== null) return "closed";
  }
  if (supervisor.isLive(session.id)) return "already";
  const assistant = findAssistant(ctx.deps.assistants, session.assistant);
  if (assistant === undefined) return "unavailable";
  // 可用性的核不起子进程（A-07）：命令在 PATH 上找不到就不踢，启动器的调用数是 0。
  if (!(await isAssistantAvailable(ctx.deps, assistant))) return "unavailable";

  // 收尾中的旧进程先等它落定（工作目录的收回在收尾序列里），再抽新检出——不然新检出会被旧收尾删掉
  // （2026-11-29 实弹：停止后的立即重启，tar 在被删的目录里解包，spawn ENOENT）。
  if (!(await supervisor.awaitExit(session.id, STOP_GRACE_MS + 5_000))) {
    ctx.deps.log.error({ sessionId: session.id, requestId: traceId }, "旧进程没有收掉，先不起新的");
    return "failed";
  }

  // 说会话的检出（A-15）抽不出来算启动失败；沙盒会话不抽检出：它站在任务工作树里（只有 cwd，
  // 进程退出不摘树——摘树归合入与废弃，A-54、A-57）。
  let workspaceDir: string | undefined;
  let cwd: string | undefined;
  if (session.kind === "sandbox") {
    const box = await sandboxOf(ctx, session);
    if (box !== undefined)
      cwd = sandboxWorktreeDir(ctx.deps.projectsRoot, session.projectId, box.task);
  } else {
    workspaceDir = join(ctx.deps.projectsRoot, ".workspaces", session.id);
    try {
      await ctx.deps.extractWorkspace({
        repoPath: ctx.deps.projectRepoPath(session.projectId),
        branch: DEFAULT_BRANCH,
        targetDir: workspaceDir,
      });
    } catch (err) {
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
      ctx.deps.log.error(
        { sessionId: session.id, requestId: traceId, err },
        "会话的检出没有抽出来",
      );
      return "failed";
    }
  }

  const outcome = await supervisor.launch({
    session,
    assistant,
    cause,
    actorId,
    traceId,
    workspaceDir,
    ...(cwd === undefined ? {} : { cwd }),
  });
  if (outcome === "failed" && workspaceDir !== undefined) {
    await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return outcome;
}

export async function startSession(
  ctx: SessionsContext,
  supervisor: Supervisor,
  caller: Caller,
  projectId: string,
  sessionId: string,
  input: { assistant?: string | undefined; reset?: boolean | undefined },
  traceId: string | undefined,
): Promise<StartSessionResult> {
  let session = await loadVisibleSession(ctx, caller, projectId, sessionId);
  if (session === undefined) return { kind: "not_found" };

  // 沙盒会话先问它所属沙盒的死活（A-54）：已合入或废弃的是终点，重置也救不回来。
  if (session.kind === "sandbox") {
    const box = await sandboxOf(ctx, session);
    if (box === undefined || box.mergedAt !== null || box.discardedAt !== null)
      return { kind: "sandbox_closed" };
  }

  // 幂等（A-12）：在跑、或在拉起的直接回；聊天位不占新位（A-24）。重置是例外（A-19），幂等闸放行。
  if (input.reset !== true && (supervisor.isLive(session.id) || session.status !== "stopped")) {
    return { kind: "ok", session };
  }

  // 能选的只有助手编号（A-02）；没点名按会话上记的，会话上没有按配置里的第一个。
  if (
    input.assistant !== undefined &&
    input.assistant !== "" &&
    session.assistant !== input.assistant
  ) {
    // 点了名就记住（会话上记「用的是哪个助手」；按工程存会话配置没有）。
    await ctx.deps.repo.updateSession(ctx.deps.db, session.id, { assistant: input.assistant });
    session = (await ctx.deps.repo.findSessionById(ctx.deps.db, session.id)) ?? session;
  }
  const preAssistant = findAssistant(ctx.deps.assistants, input.assistant ?? session.assistant);
  if (preAssistant === undefined) return { kind: "assistant_unavailable" };
  // 可用性的核对不起子进程（A-07）：命令在 PATH 上找不到就 409，启动器的调用数是 0。
  if (!(await isAssistantAvailable(ctx.deps, preAssistant)))
    return { kind: "assistant_unavailable" };

  // 聊天位配额（A-24）：数的是在跑的位（starting 的马上要跑，也算占位）。
  if (session.kind === "chat") {
    const running = await ctx.deps.repo.countChatsInStatuses(ctx.deps.db, projectId, [
      "starting",
      "running",
    ]);
    if (running >= ctx.deps.chatQuota) return { kind: "quota_exceeded" };
  }

  // 重置（A-19）：收掉当前进程、换上下文标识，从空的上下文重新开始；轨迹一条不删。
  if (input.reset === true && supervisor.isLive(session.id)) {
    supervisor.requestStop({
      sessionId: session.id,
      reason: "person",
      actorId: caller.id,
      traceId,
    });
    const dead = await supervisor.awaitExit(session.id, STOP_GRACE_MS + 5_000);
    if (!dead) {
      ctx.deps.log.error({ sessionId: session.id, requestId: traceId }, "重置时旧进程没有收掉");
      return { kind: "start_failed" };
    }
  }
  if (input.reset === true) {
    await ctx.deps.repo.updateSession(ctx.deps.db, session.id, { contextId: randomUUID() });
    await appendStandaloneEntry(
      ctx.deps,
      session.id,
      systemEntry(ctx, "重置了：从这里起，代理看不到上面的对话。"),
    );
    session = (await ctx.deps.repo.findSessionById(ctx.deps.db, session.id)) ?? session;
  }

  const outcome = await launchPreparedSession(
    ctx,
    supervisor,
    session,
    "person",
    caller.id,
    traceId,
  );
  if (outcome === "failed") return { kind: "start_failed" };
  if (outcome === "unavailable") return { kind: "assistant_unavailable" };
  const updated = await ctx.deps.repo.findSessionById(ctx.deps.db, session.id);
  return { kind: "ok", session: updated ?? session };
}

/**
 * 停止（A-17）：请代理退出，立即回 200；宽限强杀序列在监管器的后台走完。没在跑的什么都不做。
 * 2026-11-29 第 5 片加盖：收 Actor，三种请法（人、平台替人、平台自己）都在 stopRequestOf 里。
 */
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
  const stop = stopRequestOf(session.id, actor, traceId);
  const live = supervisor.requestStop(stop);
  if (!live) return { kind: "ok", session };
  // 状态先落库：响应里的会话就是 stopped（规格 A-01 的表），退出码等进程真的死了再补。
  await ctx.deps.repo.updateSession(ctx.deps.db, session.id, {
    status: "stopped",
    lastExitAt: ctx.now(),
    lastExitReason: stop.reason,
  });
  const updated = await ctx.deps.repo.findSessionById(ctx.deps.db, session.id);
  return { kind: "ok", session: updated ?? session };
}

/** 打断（A-18）：让代理停掉这一轮，进程留着。没在处理的回 200 什么都不做。 */
export async function interruptSession(
  ctx: SessionsContext,
  supervisor: Supervisor,
  caller: Caller,
  projectId: string,
  sessionId: string,
): Promise<SessionResult> {
  const session = await loadVisibleSession(ctx, caller, projectId, sessionId);
  if (session === undefined) return { kind: "not_found" };
  if (!supervisor.sendInterrupt(session.id)) return { kind: "ok", session };
  // 本轮记成被打断（轨迹一条系统条目，工作态立即翻假；代理稍后的 turn_end 不再改它）。
  await appendStandaloneEntry(ctx.deps, session.id, systemEntry(ctx, "这一轮被打断了。"));
  await ctx.deps.repo.updateSession(ctx.deps.db, session.id, { working: false });
  const updated = await ctx.deps.repo.findSessionById(ctx.deps.db, session.id);
  if (updated !== undefined) supervisor.publishStatus(session.id, updated);
  return { kind: "ok", session: updated ?? session };
}
