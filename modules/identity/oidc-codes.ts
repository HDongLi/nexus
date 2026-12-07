/**
 * 生产面认证与 OIDC 新增的错误码与回调封闭枚举（规格 PA-01、PA-12、PA-17、PA-21，2026-12-06）。
 * 既有 authErrorCodes 与 identityErrorCodes 保持原样不增键，守住 events.test.ts 与既有契约测试。
 */
export const oidcErrorCodes = {
  /** OIDC 未配置时调用发起授权接口（404，PA-12）。 */
  notConfigured: "oidc_not_configured",
  /** 并号来源账号不存在 OIDC 绑定、带有本地口令，或是管理员账号（409，PA-21）。 */
  absorbSourceInvalid: "oidc_absorb_source_invalid",
  /** 并号目标账号在同一个 issuer 下已经绑定了其他 OIDC subject（409，PA-21）。 */
  targetAlreadyLinked: "oidc_target_already_linked",
} as const;

/** 回调失败时记入 identity.oidc.login.failed 事件的封闭原因枚举（PA-25）。 */
export const OIDC_LOGIN_FAILED_REASONS = [
  "invalid_state",
  "provider_denied",
  "token_exchange_failed",
  "userinfo_failed",
  "account_disabled",
] as const;

export type OidcLoginFailedReason = (typeof OIDC_LOGIN_FAILED_REASONS)[number];

/** 回调 302 跳转 /login?oidc_error=<固定错误码> 允许的全部封闭取值（PA-17）。 */
export const OIDC_CALLBACK_ERRORS = [...OIDC_LOGIN_FAILED_REASONS, "not_configured"] as const;

export type OidcCallbackError = (typeof OIDC_CALLBACK_ERRORS)[number];
