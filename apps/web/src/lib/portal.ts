import type { paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";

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
 * 应用大厅与生产管理台的契约类型、展示纯函数与分组筛选规则（AP-05..AP-14；2026-12-11 T-0124 拆分瘦身）。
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

export const PORTAL_LIMITS = {
  subpathMax: 128,
  externalUrlMax: 512,
  descriptionMax: 200,
  categoryMax: 32,
  sortOrderMin: -10_000,
  sortOrderMax: 10_000,
} as const;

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

/** 企业价值链五大预设业务域分组（2026-12-11 T-0124 设计 §4.5）。 */
export const PORTAL_CATEGORY_PRESETS = [
  "产品与研发",
  "销售与合同",
  "生产与质量",
  "财务与人力",
  "运营与通用",
] as const;

export interface PortalIconOption {
  value: string;
  label: string;
}

/** 封闭的线性 Lucide 图标白名单及中文展示名。 */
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

export interface HealthBadgeInfo {
  tone: StatusTone;
  label: string;
  detail: string;
}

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

export function portalHealthDotClass(health: PortalHealth): string {
  if (health === "healthy") return "bg-success";
  if (health === "unhealthy" || health === "stopped" || health === "unreachable") {
    return "bg-destructive";
  }
  return "bg-ink-4";
}

export const portalDisplayName = (app: { displayName: string; slug: string }): string =>
  app.displayName === "" ? app.slug : app.displayName;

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

// ---- 路由 search 解析（?forbidden=1 & ?open=<projectId>） ----

export interface AppsSearch {
  forbidden?: string;
  open?: string;
}

export function appsSearchFrom(search: Record<string, unknown>): AppsSearch {
  const parsed: AppsSearch = {};
  if (typeof search.forbidden === "string" && search.forbidden !== "") {
    parsed.forbidden = search.forbidden;
  } else if (typeof search.forbidden === "number" && Number.isFinite(search.forbidden)) {
    parsed.forbidden = String(search.forbidden);
  }
  if (typeof search.open === "string" && search.open.trim() !== "") {
    parsed.open = search.open.trim();
  }
  return parsed;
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

// ---- 业务域分组芯片与即时关键词搜索（2026-12-11 T-0124 设计 §4.5） ----

export type PortalCategoryFilter =
  | { kind: "all" }
  | { kind: "category"; category: string }
  | { kind: "uncategorized" };

export interface PortalCategoryTab {
  key: string;
  label: string;
  count: number;
  filter: PortalCategoryFilter;
}

export function samePortalCategoryFilter(
  left: PortalCategoryFilter,
  right: PortalCategoryFilter,
): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === "category" && right.kind === "category"
    ? left.category === right.category
    : true;
}

export function collectPortalCategoryTabs(
  apps: readonly Pick<PortalApp, "category">[],
): PortalCategoryTab[] {
  const counts = new Map<string, number>();
  let uncategorized = 0;
  for (const app of apps) {
    if (app.category === "") uncategorized += 1;
    else counts.set(app.category, (counts.get(app.category) ?? 0) + 1);
  }
  const presetSet = new Set<string>(PORTAL_CATEGORY_PRESETS);
  const presetCats = PORTAL_CATEGORY_PRESETS.filter((name) => counts.has(name));
  const customCats = [...counts.keys()]
    .filter((name) => !presetSet.has(name))
    .sort((a, b) => a.localeCompare(b, "zh-CN"));

  const tabs: PortalCategoryTab[] = [
    { key: "all", label: "全部", count: apps.length, filter: { kind: "all" } },
  ];
  for (const category of [...presetCats, ...customCats]) {
    tabs.push({
      key: `cat:${category}`,
      label: category,
      count: counts.get(category) ?? 0,
      filter: { kind: "category", category },
    });
  }
  if (counts.size > 0 && uncategorized > 0) {
    tabs.push({
      key: "uncategorized",
      label: "其他/未分组",
      count: uncategorized,
      filter: { kind: "uncategorized" },
    });
  }
  return tabs;
}

export function filterPortalApps<
  T extends Pick<PortalApp, "displayName" | "slug" | "description" | "category">,
>(apps: readonly T[], query: string, filter: PortalCategoryFilter): T[] {
  const needle = query.trim().toLowerCase();
  return apps.filter((app) => {
    if (filter.kind === "category" && app.category !== filter.category) return false;
    if (filter.kind === "uncategorized" && app.category !== "") return false;
    if (needle === "") return true;
    return (
      portalDisplayName(app).toLowerCase().includes(needle) ||
      app.description.toLowerCase().includes(needle) ||
      app.category.toLowerCase().includes(needle) ||
      app.slug.toLowerCase().includes(needle)
    );
  });
}
