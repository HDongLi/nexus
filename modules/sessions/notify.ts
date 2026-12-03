import type { InspectionHit } from "./inspection.ts";

/**
 * 一条消息落了轨迹之后的那一声（2026-12-03 T-0095，设计 12「对会话模块的只增」的第二个：可省的回调，裁决 1 的 A）。
 * 规格没写到、但规格裁决 1 的「事后问」绕不开：模型层要在事后找到「那条会话」和「那条请求的请求号」，
 * 而 `Inspection` 的入参只有文本、方向、工程（IN-22 要它形状不变）。照 `onMerged`（设计 06b「模块边界」）的先例，
 * `SessionsDeps` 多一个可省的依赖，组合根把安检模块的 `review` 接进来——会话模块不 import 安检，依赖方向照旧单向。
 *
 * 调用点在 messages.ts 的 sendMessage：事务提交、publishEntry 和 publishStatus 之后，投递之前，叫一声、不等待；
 * 回调抛错只记日志，消息照常 201（同 notifyMerged 的口径）。被拦截的那条（422）和附件编号不对的那条（400）走不到这里。
 * 平台自己发的（队列派发、继续）也会走到这里：入队那一刻不问模型层（裁决 3），派发进沙盒会话、落了轨迹之后和别的消息一样问。
 *
 * 本文件是叶子（只借规则层的一个类型）：shared.ts 为了 SessionsDeps 上那个字段要回头拿 MessageInspected，所以这里不 import shared.ts。
 */
export interface MessageInspected {
  readonly sessionId: string;
  readonly projectId: string;
  readonly seq: number;
  /** 落库的那一份文本（脱敏后的，或原文）。 */
  readonly text: string;
  /** 检查件的命中：非空说明规则层已经命中。 */
  readonly hits: readonly InspectionHit[];
  /** 那条消息的请求号；平台自己发的可以没有。 */
  readonly traceId: string | undefined;
}

/** 叫一声：不给回调就什么都不做；给了就叫，抛错只记日志（带会话编号和请求号，不带正文）。 */
export function notifyInspected(
  deps: {
    onMessageInspected?: ((input: MessageInspected) => void) | undefined;
    log: { error(info: Record<string, unknown>, message: string): void };
  },
  input: MessageInspected,
): void {
  if (deps.onMessageInspected === undefined) return;
  try {
    deps.onMessageInspected(input);
  } catch (err: unknown) {
    deps.log.error(
      { err, sessionId: input.sessionId, requestId: input.traceId },
      "消息落了轨迹之后的那一声没有叫成",
    );
  }
}
