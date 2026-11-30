import type { Outcome } from "./api.ts";
import type {
  PreflightBody,
  ReleaseBody,
  ReleaseDetail,
  ReleaseLogPage,
  ReleasePage,
} from "./deploy.ts";

/**
 * 服务器页上发布那一半的节拍（设计 06b「页面」的表；规格 RL-68：发布的状态 2 秒内跟上，健康和待发布 5 秒内）。
 * 每个函数按一条查询此刻的数据定它多久重取一次，给 useOutcome 的 refetch 用（use-deploy-data.ts）；
 * 都是纯函数，单元测试表驱动（deploy-poll.test.ts）。从 deploy.ts 拆出来只为那个文件不超 400 行（2026-11-30 T-0053）。
 */

/** 绑定清单：5 秒一轮。 */
export const BINDINGS_POLL_MS = 5000;
export const RELEASE_POLL_MS = 2000;
/** 没有在途的发布时在途清单的节拍，同绑定清单。 */
export const IDLE_POLL_MS = 5000;
/** 确认卡里的预检结果放了这么久，就在后台重取、就地更新（设计 06b「页面」的页面常量）。 */
export const PREFLIGHT_STALE_MS = 30_000;
/**
 * 「成功而收尾还没结局」这个尾巴最多跟这么久：收尾那一步后端的时限是 60 秒（modules/deploy 的时限表），
 * 给到 90 秒；到点还没等到就停、照实显示，别让人对着一条永远不更新的进度。
 */
export const CLEANUP_TAIL_MS = 90_000;

function pageOf(data: Outcome<ReleasePage> | undefined): ReleasePage | undefined {
  return data?.ok === true ? data.data : undefined;
}

/** 在途清单里有没有在跑的；清单没取到（还没回、取失败）是 false。 */
function hasRunning(page: ReleasePage | undefined): boolean {
  return page !== undefined && page.releases.some((item) => item.status === "running");
}

/** 在途清单：有在途的 2 秒，没有 5 秒。 */
export function runningInterval(data: Outcome<ReleasePage> | undefined): number {
  return hasRunning(pageOf(data)) ? RELEASE_POLL_MS : IDLE_POLL_MS;
}

/**
 * 在途清单从「有」变成「没有」（2026-12-01 审查 D-08）：有一条发布收场了。进度区没经手的收场——自动发布、别的浏览器里
 * 发起的、人把进度区关了——没有别的信号，页面靠这个认，去作废历史那一份查询（规格 RL-68 的 5 秒那一档）。
 * 两次都得是取到了的清单；上一次没取到（刚打开页面、上一次取失败）不算一次转变。
 */
export function inFlightCleared(
  previous: ReleasePage | undefined,
  current: ReleasePage | undefined,
): boolean {
  return (
    previous !== undefined && hasRunning(previous) && current !== undefined && !hasRunning(current)
  );
}

/** 一条发布记录（带七步）；还没取回、取失败是 undefined。 */
export function releaseOf(data: Outcome<ReleaseBody> | undefined): ReleaseDetail | undefined {
  return data?.ok === true ? data.data.release : undefined;
}

/** 收尾那一步（七步的最后一步）有没有结局：没轮到就是还没有。 */
export function cleanupPending(release: ReleaseDetail): boolean {
  const cleanup = release.steps.find((step) => step.name === "cleanup");
  return cleanup === undefined || cleanup.status === "pending";
}

/**
 * 这条发布记录还要不要接着取（2 秒一轮）。纯函数：记录、现在的时刻、这个尾巴头一次被看到的时刻（都是浏览器自己的钟）。
 *   - 在跑：取（规格 RL-68：发布的状态 2 秒内跟上）。
 *   - 失败、被打断：它们的结局和状态在同一个事务里落库，状态一收场记录就齐了，停。
 *   - 成功：后端先记发成，再走收尾那一步并补记它的结局（规格 RL-46，收尾删旧目录失败不算发布失败）——
 *     收尾的结局一定比「成功」晚到。所以成功了也要接着取，直到收尾有了结局才停。
 *
 * 2026-11-30 整套端到端并行实弹：原来一见状态不是「在跑」就停，负载一上来页面先读到「成功」，
 * 「发布成功」旁边就永远挂着「收尾 没轮到」（单跑十一次都过，是负载小时收尾赶在了下一次轮询之前）。
 * 上限不拿记录里的 finishedAt 比：那是服务器的钟，和浏览器的不一定对得齐。tailSeenAt 还没有（头一次看到）
 * 就先接着取，由取数的那一头记下时刻。
 *
 * 2026-12-01（T-0063，退修件 (c)）：判定拆成 cleanupTail，回的不只是「还取不取」，还有「是不是因为上限到了才停」——
 * 到了上限页面停在「发布成功」加「收尾 没轮到」，原先没有一个字解释，进度区要据 capped 画那一句（CLEANUP_TAIL_NOTE）。
 * limitMs 可注入：单元测试拿小的数演，页面不传、用 CLEANUP_TAIL_MS。
 */
export interface TailDecision {
  /** 还取不取（2 秒一轮）。 */
  keep: boolean;
  /** 成功之后收尾的结局一直没到，跟满了上限才停的。别的原因停的都是 false。 */
  capped: boolean;
}
export function cleanupTail(
  release: ReleaseDetail | undefined,
  now: number,
  tailSeenAt: number | undefined,
  limitMs: number = CLEANUP_TAIL_MS,
): TailDecision {
  if (release === undefined) return { keep: false, capped: false };
  if (release.status === "running") return { keep: true, capped: false };
  if (release.status !== "succeeded" || !cleanupPending(release))
    return { keep: false, capped: false };
  const left = tailSeenAt === undefined || now - tailSeenAt < limitMs;
  return { keep: left, capped: !left };
}

/** 这条发布记录还要不要接着取：cleanupTail 的前一半（绑定行的「上一次发布」只要它）。 */
export function tracksRelease(
  release: ReleaseDetail | undefined,
  now: number,
  tailSeenAt: number | undefined,
): boolean {
  return cleanupTail(release, now, tailSeenAt).keep;
}

/** 上限到了那一刻进度区那一行：解释和怎么办（「刷新」是页头右上角那一个，它作废这一条记录、重取一次）。 */
export const CLEANUP_TAIL_NOTE = `收尾的结局还没有到：这条记录跟了 ${String(CLEANUP_TAIL_MS / 1000)} 秒就不再自动更新。点右上角的刷新再看。`;

/** 盯着的那条：还取就 2 秒一轮，否则停（判定见 tracksRelease）。 */
export function detailInterval(
  data: Outcome<ReleaseBody> | undefined,
  tailSeenAt?: number,
  now = Date.now(),
): number | false {
  return tracksRelease(releaseOf(data), now, tailSeenAt) ? RELEASE_POLL_MS : false;
}

/**
 * 日志：在跑时 2 秒接着读。收场后要把最后几行读完才停——收场之后读到空的一页才不再取
 * （状态和日志是两次请求，先看到收场、后到最后一行是常有的次序）。
 */
export function logInterval(
  data: Outcome<ReleaseLogPage> | undefined,
  finished: boolean,
): number | false {
  if (!finished) return RELEASE_POLL_MS;
  return data?.ok === true && data.data.lines.length > 0 ? RELEASE_POLL_MS : false;
}

/** 确认卡里的预检结果：有了之后每 30 秒在后台重取、就地更新；还没有的不定时取（第一下点了才取）。 */
export function preflightInterval(data: Outcome<PreflightBody> | undefined): number | false {
  return data === undefined ? false : PREFLIGHT_STALE_MS;
}
