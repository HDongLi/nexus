/**
 * 门户模块新增的三个错误码（规格 apps-portal.md「路由与总则」，2026-12-06 W2-P2-BE）。
 * 其余错误复用平台通用码：invalid_request、not_found、auth_required、auth_forbidden、csrf_origin_mismatch。
 */
export const portalErrorCodes = {
  /** 生效子路径与其他工程的生效子路径冲突（不分大小写），回 409。 */
  subpathTaken: "portal_subpath_taken",
  /** 子路径首段命中平台保留前缀，回 400。 */
  subpathReserved: "portal_subpath_reserved",
  /** 外部链接模式使用了公网明文 http:// 或非 http/https 协议，回 400。 */
  insecureEntryUrl: "portal_insecure_entry_url",
} as const;

export type PortalErrorCode = (typeof portalErrorCodes)[keyof typeof portalErrorCodes];
