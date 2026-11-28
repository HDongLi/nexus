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
 */
export async function isAssistantAvailable(
  deps: ResolvedDeps,
  assistant: { readonly id: string; readonly command: readonly string[] },
): Promise<boolean> {
  const now = deps.now().getTime();
  const cached = availabilityCache.get(assistant.id);
  if (cached !== undefined && now - cached.at < AVAILABILITY_TTL_MS) return cached.available;
  const available = await locateExecutable(assistant.command[0] ?? "");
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

/** 助手清单（A-07）：恰好三个键，代码里不写死任何一家的名字、位置、旗标。 */
export async function listAssistants(
  deps: ResolvedDeps,
): Promise<Array<{ id: string; name: string; available: boolean }>> {
  const assistants: Array<{ id: string; name: string; available: boolean }> = [];
  for (const assistant of deps.assistants) {
    assistants.push({
      id: assistant.id,
      name: assistant.name,
      available: await isAssistantAvailable(deps, assistant),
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
  // 沙盒表跟着迁移 0005 归 T-0029：仓储的两个数法还没有，这里先数出零（repo.ts 的那两个可选方法）。
  const activeSandboxes = (await ctx.deps.repo.countActiveSandboxes?.(ctx.deps.db, projectId)) ?? 0;
  const conflictSandboxes =
    (await ctx.deps.repo.countSandboxesWithConflictMark?.(ctx.deps.db, projectId)) ?? 0;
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
