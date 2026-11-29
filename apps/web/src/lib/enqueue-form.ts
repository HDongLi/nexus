import type { Explanation } from "./failure.ts";
import { redactedCount } from "./sessions.ts";
import {
  DEDUPE_KEY_MAX_CODEPOINTS,
  TASK_TEXT_MAX_CODEPOINTS,
  type InspectionHit,
  type QueuePriority,
} from "./queue.ts";

/**
 * 入队框的状态机（设计 05「页面」，2026-11-29）。做成纯函数的归约器是为了能不渲染页面就测它
 * （本仓的单元测试只测纯函数）：框的组件只负责发事件、把请求的结果交回来。
 *
 * 一次提交的结局有四种，都是常显、都要到下一次提交才换：
 * - 成功：说明和判重键清空；脱敏过的话记下几项（画的是带回的脱敏版）。
 * - 被安检拦下（422）：翻好的原因加命中的类型和次数；说明留在框里让人改。
 *   服务器拦截时什么都不落，失败体里也没有脱敏后的正文（只有类型和次数），所以页面这里
 *   画不出「脱敏版」——留在框里的是人自己刚写的原文，等他改。
 * - 别的失败：翻好的原因；说明留在框里。
 * - 登录没了：页面正在离开，什么都不留。
 */
export interface EnqueueFormState {
  text: string;
  priority: QueuePriority;
  dedupeKey: string;
  submitting: boolean;
  /** 提交过、没过页面上的校验时的那句话，挨着出错的那个字段说；那一栏一编辑就撤掉。 */
  invalid: { field: "text" | "dedupeKey"; message: string } | null;
  /** 上一次提交的失败（被拦也是失败的一种）。 */
  failure: Explanation | null;
  /** 上一次提交被安检拦下时命中的类型和次数；别的失败是 null。 */
  blockedHits: InspectionHit[] | null;
  /** 上一次提交成功、且说明被脱敏过：脱敏了几项。没脱敏过是 null。 */
  redacted: number | null;
}

export type EnqueueEvent =
  | { type: "edit"; field: "text" | "dedupeKey"; value: string }
  | { type: "priority"; value: QueuePriority }
  /** 页面上的校验没过：不提交。 */
  | { type: "invalid"; field: "text" | "dedupeKey"; message: string }
  /** 发出去了：清掉上一次的结局。 */
  | { type: "submit" }
  /** 成功。hits 是成功体里的 inspection；没带就是没脱敏。 */
  | { type: "succeeded"; hits: InspectionHit[] | undefined }
  | { type: "blocked"; explanation: Explanation; hits: InspectionHit[] }
  | { type: "failed"; explanation: Explanation }
  /** 请求结束了却没有可显示的结局（登录没了，页面正在离开）。 */
  | { type: "settled" };

export function initialEnqueueForm(): EnqueueFormState {
  return {
    text: "",
    priority: "normal",
    dedupeKey: "",
    submitting: false,
    invalid: null,
    failure: null,
    blockedHits: null,
    redacted: null,
  };
}

export function enqueueReducer(state: EnqueueFormState, event: EnqueueEvent): EnqueueFormState {
  switch (event.type) {
    case "edit": {
      const base =
        event.field === "text"
          ? { ...state, text: event.value }
          : { ...state, dedupeKey: event.value };
      // 那句话说的是上一次提交时的事：出错的这一栏一改就撤掉，没出错的另一栏改了不动它。
      return state.invalid !== null && state.invalid.field === event.field
        ? { ...base, invalid: null }
        : base;
    }
    case "priority":
      return { ...state, priority: event.value };
    case "invalid":
      return {
        ...state,
        submitting: false,
        invalid: { field: event.field, message: event.message },
      };
    case "submit":
      return {
        ...state,
        submitting: true,
        invalid: null,
        failure: null,
        blockedHits: null,
        redacted: null,
      };
    case "succeeded":
      return {
        text: "",
        priority: state.priority,
        dedupeKey: "",
        submitting: false,
        invalid: null,
        failure: null,
        blockedHits: null,
        // 空的命中列表等于没脱敏：不说「已自动脱敏 0 项」（服务器现在只在有命中时才带，页面不靠这个假设）。
        redacted:
          event.hits !== undefined && event.hits.length > 0 ? redactedCount(event.hits) : null,
      };
    case "blocked":
      return { ...state, submitting: false, failure: event.explanation, blockedHits: event.hits };
    case "failed":
      return { ...state, submitting: false, failure: event.explanation, blockedHits: null };
    case "settled":
      return { ...state, submitting: false };
  }
}

/** 页面上先挡一遍的校验（规格 Q-08、Q-12 的上限，同服务器的把关）；能提交回 null。 */
export function enqueueFormError(
  state: Pick<EnqueueFormState, "text" | "dedupeKey">,
): { field: "text" | "dedupeKey"; message: string } | null {
  const text = state.text.trim();
  if (text === "") return { field: "text", message: "先写要它做什么。" };
  if ([...text].length > TASK_TEXT_MAX_CODEPOINTS)
    return {
      field: "text",
      message: `任务说明太长：最多 ${String(TASK_TEXT_MAX_CODEPOINTS)} 个字。`,
    };
  if ([...state.dedupeKey.trim()].length > DEDUPE_KEY_MAX_CODEPOINTS)
    return {
      field: "dedupeKey",
      message: `判重键太长：最多 ${String(DEDUPE_KEY_MAX_CODEPOINTS)} 个字。`,
    };
  return null;
}

/** 发给接口的请求体：说明和判重键都去掉首尾空白（服务器也是这样存的）；判重键空着就不带。 */
export function enqueueBody(state: Pick<EnqueueFormState, "text" | "priority" | "dedupeKey">): {
  text: string;
  priority: QueuePriority;
  dedupeKey?: string;
} {
  const dedupeKey = state.dedupeKey.trim();
  return {
    text: state.text.trim(),
    priority: state.priority,
    ...(dedupeKey === "" ? {} : { dedupeKey }),
  };
}
