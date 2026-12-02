import { access } from "node:fs/promises";
import { join } from "node:path";
import type { SessionRow } from "./repo.ts";
import type { Caller, ResolvedDeps, SessionsContext } from "./shared.ts";

/**
 * 总览与助手清单（规格 A-07…A-09）。两样都是只读库加纯文件系统检查：不为任何工程跑 git、
 * 不起子进程、不读轨迹（A-09 是硬的，旧系统一次总览每个工程探一次会话、每个沙盒再跑四回 git）。
 */

/** 可用性核对的结果缓存 60 秒（设计 04「配置」）：清单每 5 秒被人拉一次，不能每次都扫 PATH。 */
const AVAILABILITY_TTL_MS = 60_000;
const availabilityCache = new Map<string, { at: number; available: boolean }>();

/**
 * 一个助手此刻能不能用：按 PATH 逐目录找它的可执行文件（Windows 认 PATHEXT），纯文件系统检查，
 * 结果缓存 60 秒——一个子进程都不为它起（设计 04「配置」）。命令找得到就算可用：装了但坏是运行时的事，
 * 启动超时会如实记 start_timeout。命令自带路径分隔符的按字面找。
 * 缓存按助手编号：改了命令之后 60 秒内清单可能还是旧的可用性（设计 04b「形状」：不变）。
 */
export async function isAssistantAvailable(
  deps: ResolvedDeps,
  assistant: { readonly id: string; readonly command: readonly string[] | unknown },
): Promise<boolean> {
  const command = assistant.command as readonly string[];
  const now = deps.now().getTime();
  const cached = availabilityCache.get(assistant.id);
  if (cached !== undefined && now - cached.at < AVAILABILITY_TTL_MS) return cached.available;
  const available = await locateExecutable(command[0] ?? "");
  availabilityCache.set(assistant.id, { at: now, available });
  return available;
}

async function locateExecutable(executable: string): Promise<boolean> {
  if (executable === "") return false;
  if (/[\\/]/.test(executable)) {
    return access(executable).then(
      () => true,
      () => false,
    );
  }
  const pathValue = process.env.PATH ?? "";
  const separator = process.platform === "win32" ? ";" : ":";
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((ext) => ext !== "")
      : [""];
  for (const dir of pathValue.split(separator)) {
    if (dir === "") continue;
    for (const ext of exts) {
      const found = await access(join(dir, `${executable}${ext}`)).then(
        () => true,
        () => false,
      );
      if (found) return true;
    }
  }
  return false;
}

/** 助手清单（A-07）：恰好三个键，代码里不写死任何一家的名字、位置、旗标。2026-12-02 T-0067 起从库读（规格 A-07 勘误）。 */
export async function listAssistants(
  deps: ResolvedDeps,
): Promise<Array<{ id: string; name: string; available: boolean }>> {
  const rows = await deps.repo.listAll(deps.db);
  const assistants: Array<{ id: string; name: string; available: boolean }> = [];
  for (const row of rows) {
    assistants.push({
      id: row.id,
      name: row.name,
      available: await isAssistantAvailable(deps, row),
    });
  }
  return assistants;
}

/** 一个会话（A-01 的表）：看不见、不存在、不属于这个工程，都是同一个 404（A-05、A-37）。 */
export async function getSession(
  ctx: SessionsContext,
  caller: Caller,
  projectId: string,
  sessionId: string,
): Promise<SessionRow | undefined> {
  if (!(await ctx.deps.canSeeProject(caller, projectId))) return undefined;
  const session = await ctx.deps.repo.findSessionById(ctx.deps.db, sessionId);
  if (session === undefined || session.projectId !== projectId) return undefined;
  return session;
}

/** 一个工程的会话清单：主会话置顶，聊天位、沙盒会话跟着（设计 04「页面」）。 */
export async function listSessions(
  ctx: SessionsContext,
  caller: Caller,
  projectId: string,
): Promise<SessionRow[] | undefined> {
  if (!(await ctx.deps.canSeeProject(caller, projectId))) return undefined;
  return ctx.deps.repo.listSessionsOfProject(ctx.deps.db, projectId);
}

/** 总览里一个工程的一条（A-08）。只读库：沙盒的两个数也是数库（A-09；库内近似口径，设计 04 的裁决 5）。 */
export async function projectState(
  ctx: SessionsContext,
  projectId: string,
): Promise<{
  session: SessionRow | undefined;
  activeSandboxes: number;
  conflictSandboxes: number;
  runningChats: number;
}> {
  const main = await ctx.deps.repo.findMainSession(ctx.deps.db, projectId);
  const runningChats = await ctx.deps.repo.countChatsInStatuses(ctx.deps.db, projectId, [
    "running",
  ]);
  // 两个沙盒数都是数库（A-09；冲突数是库内近似口径：撞过冲突还没收场的，设计 04 裁决 5）。
  const activeSandboxes = await ctx.deps.repo.countActiveSandboxes(ctx.deps.db, projectId);
  const conflictSandboxes = await ctx.deps.repo.countSandboxesWithConflictMark(
    ctx.deps.db,
    projectId,
  );
  return { session: main, activeSandboxes, conflictSandboxes, runningChats };
}

/** 总览（A-08、A-09）：只回调用者看得见的工程。工程编号的清单是工程模块的清单出口给的。 */
export async function overview(
  ctx: SessionsContext,
  caller: Caller,
): Promise<
  Array<{
    projectId: string;
    session: SessionRow | undefined;
    activeSandboxes: number;
    conflictSandboxes: number;
    runningChats: number;
  }>
> {
  const projectIds = await ctx.deps.listVisibleProjects(caller);
  const states: Array<{
    projectId: string;
    session: SessionRow | undefined;
    activeSandboxes: number;
    conflictSandboxes: number;
    runningChats: number;
  }> = [];
  for (const projectId of projectIds) {
    states.push({ projectId, ...(await projectState(ctx, projectId)) });
  }
  return states;
}

/**
 * 删除工程前工程模块要问的那一句（2026-12-02，设计 08「模块边界」；工程规格 P-40 的 a、b）：
 * 「这个工程有几个没结束的会话、几个在役的沙盒」。只读库：不跑 git、不起子进程、不挂路由、不判可见性
 * （问的人是工程模块，它已经判过）。返回值的形状由工程模块定（ProjectDeletionChecks.sessions），这里结构相同即可。
 * 没结束的会话是 starting 或 running，哪一种会话都算：代理进程还在平台手里（工程规格「术语」）。
 * 会话模块已经依赖工程模块的出口，工程模块反过来 import 它就成环——所以是「工程模块定形状，组合根接线」。
 */
export async function projectDeletionCheck(
  ctx: SessionsContext,
  projectId: string,
): Promise<{ runningSessions: number; activeSandboxes: number }> {
  const { db, repo } = ctx.deps;
  const [runningSessions, activeSandboxes] = await Promise.all([
    repo.countSessionsInStatuses(db, projectId, ["starting", "running"]),
    repo.countRunningSandboxes(db, projectId),
  ]);
  return { runningSessions, activeSandboxes };
}
