import type { Caller, SessionsContext, Supervisor } from "./shared.ts";

/**
 * 调用方的两种（2026-11-29，第 5 片加盖；规格 Q-51、裁决 5；设计 05「会话模块要加的几样」第 1、3 条）。
 *
 * 人（Caller，形状在 shared.ts）走路由，处理函数从 requireUser(c) 组出来。平台自己（PlatformCaller）没有账号：
 * 队列模块（第 5 片）以它的身份调本模块的用例——建沙盒、发消息、停会话、合入、废弃、清单，和两条只读查询。
 * 平台没有可见性可判（规格裁决 5），它建的沙盒创建人是空（Q-19、A-10 的「不是人触发的为空」）。
 *
 * 安全约束（编排者 2026-11-29 加）：平台调用方是带符号键的对象类型，只有进程内的代码 import 得到 PLATFORM
 * 才造得出来。请求体是 JSON，符号进不来；本模块的路由处理函数没有任何一条会造它。
 * 旧系统的入队口子就是「回环地址当管理员」（B-013），这条约束是不让它换个样子回来。
 *
 * 为什么不住在 shared.ts：那边 389 行贴着铁律 8 的上限，放不下；办法是拆一个文件，不是调大限额。
 */

/** 符号键。用 Symbol() 不用 Symbol.for()：不登记到全局，别的模块、另一份模块实例都造不出同一把钥匙。 */
export const PLATFORM = Symbol("nexus.sessions.platform");

export interface PlatformCaller {
  readonly [PLATFORM]: true;
  /** 替谁做的：平台替人入的队、替人点的继续带上那个人（入队的人、操作者）；平台自己做的没有。 */
  readonly behalfOf?: string | undefined;
}

/** 六个用例收的调用方：人，或者平台自己。传 Caller 的调用方不用改（只放宽）。 */
export type Actor = Caller | PlatformCaller;

export function platformCaller(behalfOf?: string): PlatformCaller {
  return behalfOf === undefined ? { [PLATFORM]: true } : { [PLATFORM]: true, behalfOf };
}

export function isPlatform(actor: Actor): actor is PlatformCaller {
  return (actor as Partial<PlatformCaller>)[PLATFORM] === true;
}

/**
 * 调用方看不看得见一个工程：人问工程模块（A-05、G-32）；平台自己没有可见性可判，一律算看得见（规格裁决 5）。
 * 人调的分支和原先的 `canSeeProject(caller, projectId)` 逐字一样。
 */
export async function actorCanSee(
  ctx: SessionsContext,
  actor: Actor,
  projectId: string,
): Promise<boolean> {
  return isPlatform(actor) || ctx.deps.canSeeProject(actor, projectId);
}

/**
 * 这位调用方在事件和拉起链上记的操作者（设计 05「记法」第 3、4 条）：人是本人；平台是它替的那个人；
 * 平台自己做的没有——事件里就不带 actorId 这个键（规格裁决 5：人入的队带上入队的人，平台自己入队的不带）。
 */
export function operatorOf(actor: Actor): string | undefined {
  return isPlatform(actor) ? actor.behalfOf : actor.id;
}

/**
 * 事件 payload 里 actorId 这一对：有操作者才带。没有操作者是缺键，不是空串——空串过不了 uuid。
 * 七个事件的 actorId 自此可省（events.ts）；人触发的路径永远带，已有事件的键集合不变。
 */
export function actorIdField(operator: string | null | undefined): { actorId?: string } {
  return operator === undefined || operator === null ? {} : { actorId: operator };
}

/**
 * 停会话的请法（设计 05「记法」第 3 条）：人停的按人记，操作者是本人；平台调用方替人停的（behalfOf）
 * 也按人记、操作者是那个人；平台自己收的按平台记、不带操作者——stopped 事件里就没有 actorId。
 */
export function stopRequestOf(
  sessionId: string,
  actor: Actor,
  traceId: string | undefined,
): Parameters<Supervisor["requestStop"]>[0] {
  if (!isPlatform(actor)) return { sessionId, reason: "person", actorId: actor.id, traceId };
  if (actor.behalfOf !== undefined)
    return { sessionId, reason: "person", actorId: actor.behalfOf, traceId };
  return { sessionId, reason: "platform", traceId };
}
