import { checkOpenhandsHealth, parseLoopbackServerUrl } from "./openhands-bridge.ts";
import { resolveExecutable } from "./process.ts";
import type { SessionRow } from "./repo.ts";
import type { Caller, ResolvedDeps, SessionsContext } from "./shared.ts";

/**
 * 总览与助手清单（规格 A-07…A-09）。两样都是只读库加纯文件系统或本机回环 /health 检查：不为任何工程跑 git、
 * 不起子进程、不读轨迹（A-09 是硬的，旧系统一次总览每个工程探一次会话、每个沙盒再跑四回 git）。
 */

/** 可用性核对的结果缓存：true 缓存 60 秒；openhands false 缓存 5 秒（2026-12-10 T-0113 设计 1A §1.2）。 */
const AVAILABILITY_TTL_MS = 60_000;
const OPENHANDS_FALSE_TTL_MS = 5_000;
type CacheMap = Map<string, { at: number; ttlMs: number; available: boolean }>;
const availabilityCaches = new WeakMap<object, CacheMap>();

function cacheOf(deps: ResolvedDeps): CacheMap {
  let map = availabilityCaches.get(deps);
  if (map === undefined) {
    map = new Map();
    availabilityCaches.set(deps, map);
  }
  return map;
}

/** 调 probeAssistant 时主动刷新该助手的可用性缓存（2026-12-10 T-0113 设计 1A §1.2）。 */
export function invalidateAssistantAvailability(deps: ResolvedDeps, assistantId: string): void {
  const map = cacheOf(deps);
  map.delete(assistantId);
  const prefix = `${assistantId}:`;
  for (const key of map.keys()) {
    if (key.startsWith(prefix)) map.delete(key);
  }
}

/**
 * 一个助手此刻能不能用（严守 A-07 / A-09）：
 * - ndjson 与 claude-code：按 PATH 逐目录找可执行文件（Windows 认 PATHEXT），缓存 60 秒，零子进程；
 * - openhands（2026-12-10 T-0113 §1.2）：不查宿主机 PATH；serverUrl 未配立即回 false（零 IO），
 *   已配则直连回环 GET /health，按 `${assistant.id}:${serverUrl}` 缓存（true 60s，false 5s，走 deps.now()）。
 */
export async function isAssistantAvailable(
  deps: ResolvedDeps,
  assistant: {
    readonly id: string;
    readonly adapter?: string | undefined;
    readonly command: readonly string[] | unknown;
  },
): Promise<boolean> {
  const cache = cacheOf(deps);
  const now = deps.now().getTime();
  if (assistant.adapter === "openhands") {
    const serverUrl = deps.openhands?.serverUrl;
    if (parseLoopbackServerUrl(serverUrl) === undefined) return false;
    const key = `${assistant.id}:${serverUrl as string}`;
    const cached = cache.get(key);
    if (cached !== undefined && now - cached.at < cached.ttlMs) return cached.available;
    const available = await checkOpenhandsHealth(deps.openhands);
    cache.set(key, {
      at: now,
      ttlMs: available ? AVAILABILITY_TTL_MS : OPENHANDS_FALSE_TTL_MS,
      available,
    });
    return available;
  }
  const command = assistant.command as readonly string[];
  const cached = cache.get(assistant.id);
  if (cached !== undefined && now - cached.at < cached.ttlMs) return cached.available;
  // 怎么找在 process.ts（2026-12-02 T-0068 挪过去：拉起前的解析和它共用同一套 PATH、PATHEXT 规则）。
  const available = (await resolveExecutable(command[0] ?? "")) !== undefined;
  cache.set(assistant.id, { at: now, ttlMs: AVAILABILITY_TTL_MS, available });
  return available;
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
