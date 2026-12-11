import type { ApiFailure, paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";

type PortalAppsOk = NonNullable<
  paths["/api/v1/portal/apps"]["get"]["responses"][200]
>["content"]["application/json"];
type ProdAdminAppsOk = NonNullable<
  paths["/api/v1/portal/admin/apps"]["get"]["responses"][200]
>["content"]["application/json"];
type UpsertPortalEntryOk = NonNullable<
  paths["/api/v1/portal/admin/apps/{projectId}"]["put"]["responses"][200]
>["content"]["application/json"];
type ResetPortalEntryOk = NonNullable<
  paths["/api/v1/portal/admin/apps/{projectId}"]["delete"]["responses"][200]
>["content"]["application/json"];

/**
 * 应用大厅与生产管理台的契约类型与纯规则（AP-05..AP-14；2026-12-07 W2-P2-FE）。
 * 全部响应与请求形状均源自生成的 @nexus/api-client，页面不手写接口路径或契约结构。
 */
export type PortalAppList = NonNullable<PortalAppsOk>;
export type PortalApp = PortalAppList["apps"][number];
export type ProdAdminAppList = NonNullable<ProdAdminAppsOk>;
export type ProdAdminApp = ProdAdminAppList["apps"][number];
export type AppEntryConfig = ProdAdminApp["entry"];
export type EntryMode = AppEntryConfig["entryMode"];
export type AuthoritySnapshot = NonNullable<ProdAdminApp["authority"]>;
export type PortalHealth = PortalApp["health"];
export type UpsertPortalEntryResult = NonNullable<UpsertPortalEntryOk>;
export type ResetPortalEntryResult = NonNullable<ResetPortalEntryOk>;

export const portalAppsKey: readonly string[] = ["portal", "apps"];
export const prodAdminAppsKey: readonly string[] = ["portal", "admin", "apps"];

// ---- 常量与默认配置（与 modules/portal/rules.ts 保持一致） ----

export const PORTAL_LIMITS = {
  subpathMax: 128,
  externalUrlMax: 512,
  descriptionMax: 200,
  sortOrderMin: -10_000,
  sortOrderMax: 10_000,
} as const;

// 2026-12-11 T-0123：契约 AppEntryConfig 扩展为 8 键后的最小类型对齐；完整分组表单在 T-0124 落地。
export const DEFAULT_ENTRY_CONFIG: AppEntryConfig = {
  entryMode: "subpath",
  subpath: "",
  externalUrl: "",
  icon: "",
  description: "",
  category: "",
  published: true,
  sortOrder: 0,
};

/** 平台保留顶层子路径前缀（AP-06），用于表单即时校验提示；后端仍为权威拦截点。 */
export const RESERVED_SUBPATHS: readonly string[] =
  "api git assets login logout signin signin-oidc apps prod feedback my-feedback projects sessions servers data-map receipts people groups settings access-tokens backups ai-gateway".split(
    " ",
  );

const RESERVED_SUBPATH_SET: ReadonlySet<string> = new Set(RESERVED_SUBPATHS);
const SUBPATH_PATTERN = /^[a-z0-9][a-z0-9/_-]{0,127}$/;

export interface PortalIconOption {
  value: string;
  label: string;
}

/** 封闭的线性 Lucide 图标白名单及中文展示名（设计 P2「契约」）。 */
export const PORTAL_ICON_OPTIONS: readonly PortalIconOption[] = [
  { value: "", label: "默认（工程头像字）" },
  { value: "app-window", label: "应用窗口（app-window）" },
  { value: "bar-chart-3", label: "数据图表（bar-chart-3）" },
  { value: "book-open", label: "知识文档（book-open）" },
  { value: "box", label: "容器盒子（box）" },
  { value: "briefcase", label: "业务办公（briefcase）" },
  { value: "calculator", label: "统计核算（calculator）" },
  { value: "clipboard-list", label: "表单清单（clipboard-list）" },
  { value: "database", label: "数据存储（database）" },
  { value: "file-text", label: "文书档案（file-text）" },
  { value: "folder", label: "文件目录（folder）" },
  { value: "globe", label: "外部站点（globe）" },
  { value: "layers", label: "服务分层（layers）" },
  { value: "layout-grid", label: "工作台网格（layout-grid）" },
  { value: "shield", label: "安全权限（shield）" },
  { value: "sparkles", label: "智能助手（sparkles）" },
  { value: "terminal", label: "运维终端（terminal）" },
  { value: "wrench", label: "工程工具（wrench）" },
];

const ALLOWED_ICON_SET: ReadonlySet<string> = new Set(
  PORTAL_ICON_OPTIONS.map((option) => option.value),
);

// ---- 展示辅助 ----

export interface HealthBadgeInfo {
  tone: StatusTone;
  label: string;
  detail: string;
}

/** 应用健康态对应的 StatusBadge 色调与文案（设计 P2「应用大厅页」）。 */
export const PORTAL_HEALTH_BADGE: Record<PortalHealth, HealthBadgeInfo> = {
  healthy: { tone: "ok", label: "正常", detail: "应用运行正常" },
  unhealthy: { tone: "fail", label: "异常", detail: "健康检查未通过" },
  stopped: { tone: "fail", label: "异常", detail: "应用进程已停止" },
  unreachable: { tone: "fail", label: "异常", detail: "服务器暂时连不上" },
  unknown: { tone: "neutral", label: "未知", detail: "尚未收到探测结果或探测出错" },
  disabled: { tone: "neutral", label: "已停用", detail: "部署绑定已停用" },
  not_deployed: { tone: "neutral", label: "未部署", detail: "尚未完成部署" },
};

export const portalHealthInfo = (health: PortalHealth): HealthBadgeInfo =>
  PORTAL_HEALTH_BADGE[health];

/** 应用展示名：显示名为空时回落工程短名（AP-13）。 */
export const portalDisplayName = (app: { displayName: string; slug: string }): string =>
  app.displayName === "" ? app.slug : app.displayName;

/** 应用头像字：未配置图标时回落工程头像字或展示名首码点（AP-13）。 */
export function portalAvatarLetter(app: {
  avatar: string;
  displayName: string;
  slug: string;
}): string {
  if (app.avatar !== "") return app.avatar;
  return Array.from(portalDisplayName(app))[0] ?? "?";
}

export const codepointLength = (text: string): number => [...text].length;

// ---- 管理员普通用户视角预览 cookie（nx_as_user=1，AP-13 / PA-08） ----

export const AS_USER_COOKIE_NAME = "nx_as_user";

export function isAsUserPreviewCookie(cookieHeader: string): boolean {
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === AS_USER_COOKIE_NAME) {
      return part.slice(eq + 1).trim() === "1";
    }
  }
  return false;
}

export const asUserPreviewCookieString = (enabled: boolean): string =>
  enabled
    ? `${AS_USER_COOKIE_NAME}=1; Path=/; SameSite=Lax; Max-Age=86400`
    : `${AS_USER_COOKIE_NAME}=; Path=/; SameSite=Lax; Max-Age=0`;

export const readAsUserPreview = (): boolean =>
  typeof document !== "undefined" && isAsUserPreviewCookie(document.cookie);

export function writeAsUserPreview(enabled: boolean): void {
  if (typeof document !== "undefined") document.cookie = asUserPreviewCookieString(enabled);
}

// ---- 路由 search 解析 ----

export interface AppsSearch {
  forbidden?: string;
}

export function appsSearchFrom(search: Record<string, unknown>): AppsSearch {
  if (typeof search.forbidden === "string" && search.forbidden !== "") {
    return { forbidden: search.forbidden };
  }
  if (typeof search.forbidden === "number" && Number.isFinite(search.forbidden)) {
    return { forbidden: String(search.forbidden) };
  }
  return {};
}

export const isForbiddenSearch = (search: AppsSearch): boolean => search.forbidden === "1";

export interface MyFeedbackSearch {
  projectId?: string;
}

export function myFeedbackSearchFrom(search: Record<string, unknown>): MyFeedbackSearch {
  if (typeof search.projectId === "string" && search.projectId.trim() !== "") {
    return { projectId: search.projectId.trim() };
  }
  return {};
}

// ---- 入口编辑表单草稿、预览与校验 ----

export interface EntryDraft {
  entryMode: EntryMode;
  subpath: string;
  externalUrl: string;
  icon: string;
  description: string;
  published: boolean;
  sortOrderText: string;
}

export interface EntryFieldErrors {
  subpath?: string;
  externalUrl?: string;
  icon?: string;
  description?: string;
  sortOrder?: string;
}

export function draftFromEntry(entry: AppEntryConfig): EntryDraft {
  return {
    entryMode: entry.entryMode,
    subpath: entry.subpath,
    externalUrl: entry.externalUrl,
    icon: entry.icon,
    description: entry.description,
    published: entry.published,
    sortOrderText: String(entry.sortOrder),
  };
}

export function isDefaultEntry(entry: AppEntryConfig): boolean {
  return (
    entry.entryMode === DEFAULT_ENTRY_CONFIG.entryMode &&
    entry.subpath === DEFAULT_ENTRY_CONFIG.subpath &&
    entry.externalUrl === DEFAULT_ENTRY_CONFIG.externalUrl &&
    entry.icon === DEFAULT_ENTRY_CONFIG.icon &&
    entry.description === DEFAULT_ENTRY_CONFIG.description &&
    entry.category === DEFAULT_ENTRY_CONFIG.category &&
    entry.published === DEFAULT_ENTRY_CONFIG.published &&
    entry.sortOrder === DEFAULT_ENTRY_CONFIG.sortOrder
  );
}

/** 实时预览生效后的跳转地址，供管理员在编辑时即时核对。 */
export function previewEntryUrl(
  slug: string,
  draft: Pick<EntryDraft, "entryMode" | "subpath" | "externalUrl">,
): string {
  if (draft.entryMode === "external") {
    const trimmed = draft.externalUrl.trim();
    return trimmed === "" ? "（待填写外部地址）" : trimmed;
  }
  const trimmed = draft.subpath.trim();
  return `/${(trimmed === "" ? slug : trimmed).toLowerCase()}/`;
}

function isLocalOrPrivateSuffixHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "[::1]") return true;
  const host = lower.endsWith(".") ? lower.slice(0, -1) : lower;
  if (host === "" || host.startsWith(".")) return false;
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^127\.(?:[0-9]{1,3}\.){2}[0-9]{1,3}$/.test(host) ||
    (host.endsWith(".local") && host.length > ".local".length) ||
    (host.endsWith(".internal") && host.length > ".internal".length)
  );
}

function subpathErrorOf(subpath: string): string | undefined {
  if (subpath === "") return undefined;
  if (
    !SUBPATH_PATTERN.test(subpath) ||
    subpath.endsWith("/") ||
    subpath.includes("//") ||
    subpath.includes("..")
  ) {
    return "仅支持小写字母、数字、/、_、-，不能以 / 开头或结尾，也不能包含 .. 或 //。";
  }
  const first = subpath.split("/")[0]?.toLowerCase() ?? "";
  if (RESERVED_SUBPATH_SET.has(first)) {
    return `首段「${first}」为平台保留前缀，请换一个路径前缀。`;
  }
  return undefined;
}

function externalUrlErrorOf(raw: string): string | undefined {
  if (raw === "") return "外部链接模式下必须填写完整地址。";
  if (raw.length > PORTAL_LIMITS.externalUrlMax) {
    return `地址长度不能超过 ${String(PORTAL_LIMITS.externalUrlMax)} 个字符。`;
  }
  if (/[\p{Cc}\u{2028}\u{2029}\s]/u.test(raw)) return "地址中不能包含空白或控制字符。";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return "请输入合法的完整地址（如 https://app.example.com/）。";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "仅允许 https:// 协议（或内网地址的 http://），不接受其他协议。";
  }
  if (parsed.hostname === "") return "地址缺少主机名。";
  const schemeEnd = raw.indexOf("://");
  const authority = schemeEnd < 0 ? "" : (raw.slice(schemeEnd + 3).split(/[/?#]/, 1)[0] ?? "");
  if (parsed.username !== "" || parsed.password !== "" || authority.includes("@")) {
    return "地址中不能内嵌用户名或密码。";
  }
  if (parsed.protocol === "http:" && !isLocalOrPrivateSuffixHost(parsed.hostname)) {
    return "公网地址必须使用 https://；仅 localhost、回环地址或 .local/.internal 允许 http://。";
  }
  return undefined;
}

export type ParseDraftResult =
  | { ok: true; value: AppEntryConfig }
  | { ok: false; errors: EntryFieldErrors };

/** 校验并规整入口表单草稿为严格七键的 AppEntryConfig（AP-02、AP-06、AP-07）。 */
export function parseEntryDraft(draft: EntryDraft): ParseDraftResult {
  const errors: EntryFieldErrors = {};
  if (!ALLOWED_ICON_SET.has(draft.icon)) errors.icon = "图标不在允许的集合内。";
  if (codepointLength(draft.description) > PORTAL_LIMITS.descriptionMax) {
    errors.description = `简介最多 ${String(PORTAL_LIMITS.descriptionMax)} 字。`;
  }
  const orderRaw = draft.sortOrderText.trim();
  const sortOrder = /^-?\d+$/.test(orderRaw) ? Number(orderRaw) : Number.NaN;
  if (
    !Number.isInteger(sortOrder) ||
    sortOrder < PORTAL_LIMITS.sortOrderMin ||
    sortOrder > PORTAL_LIMITS.sortOrderMax
  ) {
    errors.sortOrder = `排序权重须为 ${String(PORTAL_LIMITS.sortOrderMin)} 到 ${String(PORTAL_LIMITS.sortOrderMax)} 之间的整数。`;
  }
  const subpath = draft.entryMode === "subpath" ? draft.subpath.trim() : "";
  const externalUrl = draft.entryMode === "external" ? draft.externalUrl.trim() : "";
  if (draft.entryMode === "subpath") {
    const problem = subpathErrorOf(subpath);
    if (problem !== undefined) errors.subpath = problem;
  } else {
    const problem = externalUrlErrorOf(externalUrl);
    if (problem !== undefined) errors.externalUrl = problem;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      entryMode: draft.entryMode,
      subpath,
      externalUrl,
      icon: draft.icon,
      description: draft.description,
      category: "",
      published: draft.published,
      sortOrder,
    },
  };
}

// ---- Portal 专属错误翻译（与 lib/failure.ts 解耦，不修改 failure.ts） ----

export function explainPortalFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  switch (failure.code) {
    case "portal_subpath_taken":
      return {
        title: "子路径已被占用",
        detail: "该生效子路径与其他工程冲突（不区分大小写）。请更换子路径再试。",
      };
    case "portal_subpath_reserved":
      return {
        title: "子路径命中保留前缀",
        detail: "子路径首段为平台自身保留前缀（如 api、apps、prod、login 等），请更换前缀。",
      };
    case "portal_insecure_entry_url":
      return {
        title: "外部链接不安全",
        detail:
          "公网地址禁止使用明文 http:// 或非 http/https 协议；请改用 https://，或仅对 localhost / .local / .internal 使用 http://。",
      };
    default:
      return explainFailure(failure, details);
  }
}
