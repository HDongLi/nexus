import type { ApiFailure, paths } from "@nexus/api-client";
import { safeRedirectTarget } from "./auth-gate.ts";
import { accountTitle, type Account } from "./people.ts";

type OidcStatusOk = NonNullable<
  paths["/api/v1/auth/oidc/status"]["get"]["responses"][200]
>["content"]["application/json"];
type OidcLogoutOk = NonNullable<
  paths["/api/v1/auth/oidc/logout"]["post"]["responses"][200]
>["content"]["application/json"];
type OidcLinksOk = NonNullable<
  paths["/api/v1/identity/oidc-links"]["get"]["responses"][200]
>["content"]["application/json"];
type AbsorbOk = NonNullable<
  paths["/api/v1/identity/sso-absorb"]["post"]["responses"][200]
>["content"]["application/json"];

/** OIDC 启用状态探测回体（规格 PA-10）。 */
export type OidcStatus = NonNullable<OidcStatusOk>;

/** OIDC 联动登出回体（规格 PA-20）。 */
export type OidcLogoutResponse = NonNullable<OidcLogoutOk>;

/** 管理员查询全部外部身份绑定的回体（规格 PA-22）。 */
export type OidcLinksList = NonNullable<OidcLinksOk>;

/** 单条外部身份绑定记录（九个键，不含口令散列与令牌）。 */
export type OidcLink = OidcLinksList["links"][number];

/** 安全并号成功回体（规格 PA-21）。 */
export type AbsorbResult = NonNullable<AbsorbOk>;

/**
 * 与 failure.ts 的 Explanation 同形；不反向 import failure.ts，避免与 failure.ts 形成循环依赖（no-circular）。
 */
export interface OidcExplanation {
  title: string;
  detail: string;
  requestId?: string;
}

/** 回调 302 跳转 /login?oidc_error=<固定错误码> 允许的全部封闭取值（规格 PA-17、PA-26）。 */
export const OIDC_CALLBACK_ERRORS = [
  "provider_denied",
  "invalid_state",
  "token_exchange_failed",
  "userinfo_failed",
  "account_disabled",
  "not_configured",
] as const;

export type OidcCallbackError = (typeof OIDC_CALLBACK_ERRORS)[number];

const CALLBACK_ERROR_COPY: Record<OidcCallbackError, OidcExplanation> = {
  account_disabled: {
    title: "账号已停用",
    detail: "该账号已停用，请联系管理员。",
  },
  invalid_state: {
    title: "登录状态已过期",
    detail: "登录状态已过期，请重新点击登录。",
  },
  provider_denied: {
    title: "企业登录未通过",
    detail: "身份中心拒绝了本次登录，请重试或改用口令登录。",
  },
  token_exchange_failed: {
    title: "企业登录没有完成",
    detail: "未能与身份中心完成凭证交换，请稍后重试或改用口令登录。",
  },
  userinfo_failed: {
    title: "无法读取账号信息",
    detail: "未能从身份中心获取账号信息，请稍后重试或联系管理员。",
  },
  not_configured: {
    title: "未启用企业登录",
    detail: "当前平台未配置企业单点登录，请使用用户名与口令登录。",
  },
};

function isOidcCallbackError(value: string): value is OidcCallbackError {
  return (OIDC_CALLBACK_ERRORS as readonly string[]).includes(value);
}

/**
 * 把 /login?oidc_error=... 里的封闭错误码翻成中文提示；未命中封闭枚举一律忽略（返回 null），
 * 绝不把地址栏原文回显到页面上（规格 PA-17、PA-26）。
 */
export function explainOidcCallbackError(code: string | undefined): OidcExplanation | null {
  if (code === undefined || !isOidcCallbackError(code)) return null;
  return CALLBACK_ERROR_COPY[code];
}

/**
 * OIDC 与并号新增错误码的中文翻译（规格 PA-01、PA-12、PA-21，2026-12-07 W2-P1-FE）。
 * 都是预期内的 404/409 失败：说清原因和下一步，不带请求号。
 */
export function oidcFailure(failure: ApiFailure): OidcExplanation | undefined {
  switch (failure.code) {
    case "oidc_not_configured":
      return {
        title: "未启用企业登录",
        detail: "当前平台未配置企业单点登录，请改用本地用户名与口令登录。",
      };
    case "oidc_absorb_source_invalid":
      return {
        title: "源账号不符合并号条件",
        detail: "只有无本地口令、非管理员且已绑定 SSO 的纯自动建号才能并入已有账号。",
      };
    case "oidc_target_already_linked":
      return {
        title: "目标账号已绑定同来源 SSO",
        detail: "目标账号在同一身份中心下已经绑定了其他 SSO 身份，请换一个目标账号。",
      };
    default:
      return undefined;
  }
}

/** 避免回跳落回 OIDC 授权或回调端点自身造成重定向循环（规格 PA-13）。 */
function isOidcAuthPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return (
    lower === "/signin-oidc" ||
    lower.startsWith("/signin-oidc/") ||
    lower === "/api/v1/auth/oidc/callback" ||
    lower === "/api/v1/auth/oidc/signin"
  );
}

/** 构造整页跳转至后端 OIDC 授权入口的地址（设计 P1「界面设计」）。 */
export function oidcSigninHref(target: string): string {
  const safe = safeRedirectTarget(target);
  const pathname = safe.split(/[?#]/, 1)[0] ?? "/";
  const next = isOidcAuthPath(pathname) ? "/" : safe;
  return `/api/v1/auth/oidc/signin?next=${encodeURIComponent(next)}`;
}

/** 登录页企业按钮文案：空串回落「企业账号」。 */
export function oidcSigninButtonLabel(providerName: string): string {
  const name = providerName.trim() === "" ? "企业账号" : providerName.trim();
  return `使用 ${name} 登录`;
}

/** 按 userId 索引全部外部身份绑定，前端关联不改动 Account 七键形状（设计 P1）。 */
export function indexOidcLinksByUser(links: readonly OidcLink[]): Map<string, OidcLink[]> {
  const byUser = new Map<string, OidcLink[]>();
  for (const link of links) {
    const existing = byUser.get(link.userId);
    if (existing === undefined) byUser.set(link.userId, [link]);
    else existing.push(link);
  }
  return byUser;
}

/**
 * 仅对无本地口令（hasPassword === false）、非管理员（isAdmin === false）且已绑定 SSO
 * 的纯 JIT 账号开放「并入已有账号」入口（规格 PA-21、PA-27）。
 */
export function canAbsorbSource(
  account: Pick<Account, "id" | "isAdmin">,
  links: readonly OidcLink[],
): boolean {
  if (account.isAdmin || links.length === 0) return false;
  return links.every((link) => !link.hasPassword && !link.isAdmin);
}

/**
 * 筛出并号可选目标账号：排除源账号自身，以及在同一 issuer 下已经绑定了 SSO 的账号（规格 PA-21、设计 P1）。
 */
export function absorbTargetCandidates(
  sourceId: string,
  accounts: readonly Account[],
  linksByUser: ReadonlyMap<string, readonly OidcLink[]>,
): Account[] {
  const sourceLinks = linksByUser.get(sourceId) ?? [];
  const sourceIssuers = new Set(sourceLinks.map((link) => link.issuer));
  return accounts.filter((candidate) => {
    if (candidate.id === sourceId) return false;
    const candidateLinks = linksByUser.get(candidate.id) ?? [];
    return !candidateLinks.some((link) => sourceIssuers.has(link.issuer));
  });
}

/** 目标账号下拉选项文案：显示名（用户名），必要时标出管理员或已停用。 */
export function absorbTargetLabel(
  account: Pick<Account, "username" | "displayName" | "isAdmin" | "isDisabled">,
): string {
  const title = accountTitle(account);
  const base = title === account.username ? title : `${title}（${account.username}）`;
  const tags: string[] = [];
  if (account.isAdmin) tags.push("管理员");
  if (account.isDisabled) tags.push("已停用");
  return tags.length > 0 ? `${base} · ${tags.join(" · ")}` : base;
}
