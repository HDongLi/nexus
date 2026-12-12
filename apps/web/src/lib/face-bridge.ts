import type { ApiFailure, paths } from "@nexus/api-client";
import { HOME_PATH, safeRedirectTarget } from "./auth-gate.ts";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";

type BridgeStatusOk = NonNullable<
  paths["/api/v1/bridge/status"]["get"]["responses"][200]
>["content"]["application/json"];
type BridgeSsoTicketOk = NonNullable<
  paths["/api/v1/bridge/sso-tickets"]["post"]["responses"][201]
>["content"]["application/json"];
type BridgeSsoExchangeOk = NonNullable<
  paths["/api/v1/bridge/sso-exchange"]["post"]["responses"][200]
>["content"]["application/json"];
type BridgeSyncedUsersOk = NonNullable<
  paths["/api/v1/bridge/synced-users"]["get"]["responses"][200]
>["content"]["application/json"];

/**
 * 跨面协同桥契约类型、同步手势开新标签协议、单点换票地址片段解析与错误翻译
 * （2026-12-10 T-0118；2026-12-12 T-0131 增补同步手势开窗与异常关窗协议，设计 §3）。
 * 所有接口结构均源自生成的 @nexus/api-client，页面不手写接口路径与响应形状。
 */
export type BridgeStatus = NonNullable<BridgeStatusOk>;
export type BridgeSsoTicketResult = NonNullable<BridgeSsoTicketOk>;
export type BridgeSsoExchangeResult = NonNullable<BridgeSsoExchangeOk>;
export type BridgeSyncedUsersList = NonNullable<BridgeSyncedUsersOk>;
export type BridgeSyncedUser = BridgeSyncedUsersList["users"][number];

export const BRIDGE_DEFAULT_TARGET = "/dev";
export const BRIDGE_TICKET_MIN_LENGTH = 20;
export const BRIDGE_TICKET_MAX_LENGTH = 200;

/** 仅当生产节点已启用跨面桥且配置了目标研发工作台 Origin 时，才渲染跨面开发入口。 */
export function canJumpToDevWorkbench(status: BridgeStatus | undefined): boolean {
  return (
    status !== undefined &&
    status.mode === "prod" &&
    status.targetDevOrigin !== null &&
    status.targetDevOrigin.trim() !== ""
  );
}

/**
 * 跨面换票落地后的站内回跳路径净化：
 * 缺省跳入 `/dev`；若给定路径是合法站内相对路径且非公开登录/换票页则保留，外域或自环路径一律回退 `/dev`。
 */
export function sanitizeBridgeTarget(value: unknown): string {
  if (typeof value !== "string") return BRIDGE_DEFAULT_TARGET;
  const trimmed = value.trim();
  if (trimmed === "") return BRIDGE_DEFAULT_TARGET;
  if (trimmed === HOME_PATH) return HOME_PATH;
  const checked = safeRedirectTarget(trimmed);
  if (checked === HOME_PATH) return BRIDGE_DEFAULT_TARGET;
  if (checked === "/signin-oidc" || checked.startsWith("/signin-oidc?")) {
    return BRIDGE_DEFAULT_TARGET;
  }
  if (checked === "/api" || checked.startsWith("/api/")) {
    return BRIDGE_DEFAULT_TARGET;
  }
  return checked;
}

export interface BridgePopupHandle {
  opener: unknown;
  readonly closed: boolean;
  readonly location: {
    replace: (url: string) => void;
  };
  close: () => void;
}

export interface BridgeWindowHost {
  open: (url?: string, target?: string) => BridgePopupHandle | null;
  readonly location: {
    assign: (url: string) => void;
  };
}

export type BlankBridgeTabSettlement =
  | { readonly ok: true; readonly redirectUrl: string }
  | { readonly ok: false };

/**
 * 点击同步帧内（`await POST /api/v1/bridge/sso-tickets` 之前）立即打开空白新标签页并切断 `opener` 引用（设计 §3）：
 * 切勿在 `window.open` 第三参数传 `"noopener"`（规范要求返回 `null` 导致后续无法导航），改为拿回句柄后立即置 `opener = null`。
 */
export function openBlankBridgeTab(win: Pick<BridgeWindowHost, "open">): BridgePopupHandle | null {
  const popup = win.open("about:blank", "_blank");
  if (popup !== null) {
    popup.opener = null;
  }
  return popup;
}

/**
 * 单点换票异步返回后处置预先打开的空白新标签页（设计 §3 第 3–4 步）：
 * - 签票成功：对存活的空白新标签执行 `location.replace`（无历史残留）；若 `popup === null` 降级当前页 `location.assign`；
 * - 签票失败：立即调用 `popup.close()` 关闭空白占位标签页，绝不残留空白孤儿页。
 */
export function settleBlankBridgeTab(
  win: Pick<BridgeWindowHost, "location">,
  popup: BridgePopupHandle | null,
  settlement: BlankBridgeTabSettlement,
): "popup_replaced" | "fallback_assigned" | "popup_closed" | "noop" {
  if (settlement.ok) {
    if (popup === null) {
      win.location.assign(settlement.redirectUrl);
      return "fallback_assigned";
    }
    if (!popup.closed) {
      popup.location.replace(settlement.redirectUrl);
      return "popup_replaced";
    }
    return "noop";
  }
  if (popup !== null && !popup.closed) {
    popup.close();
    return "popup_closed";
  }
  return "noop";
}

export interface BridgeHashPayload {
  ticket: string;
  nextPath: string;
}

/** 从 `window.location.hash`（形如 `#ticket=...&next=%2Fdev`）解析一次性票据与站内目标路径。 */
export function parseBridgeLoginHash(rawHash: string): BridgeHashPayload {
  const body = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  const params = new URLSearchParams(body);
  const ticket = (params.get("ticket") ?? "").trim();
  const nextRaw = params.get("next");
  return {
    ticket,
    nextPath: nextRaw === null ? BRIDGE_DEFAULT_TARGET : sanitizeBridgeTarget(nextRaw),
  };
}

/** 校验提取出的票据是否满足契约长度约束（避免明显空缺或残缺片段触发无意义的 400 请求）。 */
export function isPlausibleBridgeTicket(ticket: string): boolean {
  return ticket.length >= BRIDGE_TICKET_MIN_LENGTH && ticket.length <= BRIDGE_TICKET_MAX_LENGTH;
}

/** 按 userId 建立跨面无口令同步用户的 O(1) 索引表。 */
export function indexSyncedUsersById(
  users: readonly BridgeSyncedUser[],
): ReadonlyMap<string, BridgeSyncedUser> {
  const map = new Map<string, BridgeSyncedUser>();
  for (const user of users) {
    map.set(user.userId, user);
  }
  return map;
}

/** 人员清单与协作者选人列表展示的同步来源短标签。 */
export function formatSyncedSourceLabel(sourceNode: string): string {
  return `同步自 ${sourceNode}`;
}

/** 研发面意见分拣行展示的来源生产节点徽标文案。 */
export function formatFeedbackSourceLabel(sourceNode: string): string {
  return `来源 ${sourceNode}`;
}

/** 汇总意见分拣池可选的来源节点清单（对端配置节点 + 当前列表已出现节点 + 当前已选节点，去重升序）。 */
export function collectFeedbackSourceNodes(
  peerNodes: readonly string[] | undefined,
  items: readonly { sourceNode?: string | null | undefined }[] | undefined,
  selectedSourceNode: string | undefined,
): string[] {
  const set = new Set<string>();
  if (peerNodes !== undefined) {
    for (const node of peerNodes) {
      const trimmed = node.trim();
      if (trimmed !== "" && trimmed !== "local") set.add(trimmed);
    }
  }
  if (items !== undefined) {
    for (const item of items) {
      const trimmed = item.sourceNode?.trim() ?? "";
      if (trimmed !== "" && trimmed !== "local") set.add(trimmed);
    }
  }
  const current = selectedSourceNode?.trim() ?? "";
  if (current !== "" && current !== "local") set.add(current);
  return [...set].sort();
}

function withRequestId(base: { title: string; detail: string }, rawReqId: string): Explanation {
  const trimmed = rawReqId.trim();
  return trimmed !== "" && trimmed !== "unknown" ? { ...base, requestId: trimmed } : base;
}

/** 跨面协同桥与跨面托管意见的语义化错误翻译（签票失败保留 requestId 供管理员对日志，设计 §3）。 */
export function explainBridgeFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  switch (failure.code) {
    case "bridge_not_configured":
      return withRequestId(
        {
          title: "跨面跳转尚未启用",
          detail: "当前生产节点未配置研发工作台连接，请联系系统管理员。",
        },
        failure.requestId,
      );
    case "bridge_account_conflict":
      return withRequestId(
        {
          title: "同名账号冲突，已拒绝免密跳转",
          detail:
            "目标研发工作台存在同名本机或异源节点账号。为保护账号安全拒绝跨面换票，请直接使用研发面凭据登录或联系系统管理员。",
        },
        failure.requestId,
      );
    case "bridge_user_disabled":
      return withRequestId(
        {
          title: "账号已停用",
          detail: "当前账号在生产节点或研发工作台已被停用，请联系系统管理员恢复。",
        },
        failure.requestId,
      );
    case "bridge_tickets_busy":
      return withRequestId(
        {
          title: "换票请求过多",
          detail: "研发工作台当前在途单点票据已达上限，请稍后再试。",
        },
        failure.requestId,
      );
    case "bridge_peer_unreachable":
      return withRequestId(
        {
          title: "连不上研发工作台",
          detail:
            "当前无法连接研发工作台签发单点票据，请稍后再试；若持续失败请带请求号联系管理员。",
        },
        failure.requestId,
      );
    case "bridge_ticket_invalid":
      return {
        title: "单点登录票据已失效",
        detail:
          "该一次性票据已超过 60 秒有效期、已被使用过，或账号状态已变更。请返回生产面重新发起跳转，或直接登录研发工作台。",
      };
    case "feedback_managed_on_dev":
      return {
        title: "意见已交由研发工作台统一分拣",
        detail: "当前生产节点的意见已自动汇聚至研发工作台集中处理，请前往研发工作台操作。",
      };
    default:
      return explainFailure(failure, details);
  }
}
