/**
 * 门户模块的纯规则：子路径格式与保留前缀表、外部链接安全检查、允许图标白名单、默认推导、
 * 排序与零组授权告警判定（规格 AP-02、AP-05 至 AP-09；设计 P2，2026-12-06 W2-P2-BE）。
 * 全部是无副作用的纯函数，不碰数据库与外部模块。
 */

export const LIMITS = {
  subpathMax: 128,
  externalUrlMax: 512,
  iconMax: 32,
  descriptionMax: 200,
  categoryMax: 32,
  sortOrderMin: -10_000,
  sortOrderMax: 10_000,
} as const;

/** 平台自身占用的顶层路径前缀，禁止被托管应用子路径占用（AP-06）。 */
export const RESERVED_SUBPATHS = [
  "api",
  "git",
  "assets",
  "login",
  "logout",
  "signin",
  "signin-oidc",
  "apps",
  "prod",
  "feedback",
  "my-feedback",
  "projects",
  "sessions",
  "servers",
  "data-map",
  "receipts",
  "people",
  "groups",
  "settings",
  "access-tokens",
  "backups",
  "ai-gateway",
] as const;

const RESERVED_SUBPATH_SET: ReadonlySet<string> = new Set(RESERVED_SUBPATHS);

/** 允许配置的图标白名单：空串表示回退工程头像字或短名首字（设计 P2「契约」）。 */
export const ALLOWED_ICONS = [
  "",
  "app-window",
  "bar-chart-3",
  "book-open",
  "box",
  "briefcase",
  "calculator",
  "clipboard-list",
  "database",
  "file-text",
  "folder",
  "globe",
  "layers",
  "layout-grid",
  "shield",
  "sparkles",
  "terminal",
  "wrench",
] as const;

const ALLOWED_ICON_SET: ReadonlySet<string> = new Set(ALLOWED_ICONS);

/** 自定义子路径的合法字符与长度范围（AP-06）；另单独拦截尾部 `/` 与连续 `//`。 */
export const SUBPATH_PATTERN = /^[a-z0-9][a-z0-9/_-]{0,127}$/;

export type EntryMode = "subpath" | "external";

export interface EntryConfigLike {
  entryMode: EntryMode;
  subpath: string;
  externalUrl: string;
  icon: string;
  description: string;
  category: string;
  published: boolean;
  sortOrder: number;
}

/** 一段文本的 Unicode 码点数（一个四字节字符算一个，AP-02）。 */
export function codepoints(text: string): number {
  return [...text].length;
}

export type CategoryValidation = { ok: true; value: string } | { ok: false; message: string };

const CATEGORY_FORBIDDEN_CHARS = /[\p{Cc}\u{2028}\u{2029}]/u;

/**
 * 校验并规整企业业务域分组（规格 AP-02；2026-12-11 T-0123）：
 * 先拒绝任何控制字符与行/段分隔符，再剥离首尾空白（纯空白串规整为空串），最后按 Unicode 码点数校验 0..32。
 */
export function validateCategory(raw: string): CategoryValidation {
  if (CATEGORY_FORBIDDEN_CHARS.test(raw)) {
    return { ok: false, message: "业务域分组不能包含控制字符或换行" };
  }
  const value = raw.trim();
  if (codepoints(value) > LIMITS.categoryMax) {
    return {
      ok: false,
      message: `业务域分组最多 ${String(LIMITS.categoryMax)} 个码点`,
    };
  }
  return { ok: true, value };
}

export function isAllowedIcon(icon: string): boolean {
  return ALLOWED_ICON_SET.has(icon);
}

/** 生效子路径（小写归一）：空串时回退工程短名（AP-05、AP-06）。 */
export function effectiveSubpathOf(slug: string, subpath: string): string {
  return (subpath === "" ? slug : subpath).toLowerCase();
}

export function isReservedSubpath(subpath: string): boolean {
  const first = subpath.split("/")[0]?.toLowerCase() ?? "";
  return first !== "" && RESERVED_SUBPATH_SET.has(first);
}

export type SubpathValidation =
  | { ok: true }
  | { ok: false; reason: "invalid" }
  | { ok: false; reason: "reserved"; segment: string };

/** 校验自定义子路径：空串合法（回退工程短名）；非空须合正则、无尾斜杠与连续斜杠、首段不在保留前缀表（AP-06）。 */
export function validateSubpath(subpath: string): SubpathValidation {
  if (subpath === "") return { ok: true };
  if (
    !SUBPATH_PATTERN.test(subpath) ||
    subpath.endsWith("/") ||
    subpath.includes("//") ||
    subpath.includes("..")
  ) {
    return { ok: false, reason: "invalid" };
  }
  const segment = subpath.split("/")[0]?.toLowerCase() ?? "";
  if (RESERVED_SUBPATH_SET.has(segment)) {
    return { ok: false, reason: "reserved", segment };
  }
  return { ok: true };
}

/** 明文 http:// 仅放行 localhost、回环地址、.local 与 .internal 私有后缀（AP-07）。 */
export function isLocalOrPrivateSuffixHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "[::1]") return true;
  const host = lower.endsWith(".") ? lower.slice(0, -1) : lower;
  if (host === "" || host.startsWith(".")) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^127\.(?:[0-9]{1,3}\.){2}[0-9]{1,3}$/.test(host)) return true;
  if (host.endsWith(".local") && host.length > ".local".length) return true;
  if (host.endsWith(".internal") && host.length > ".internal".length) return true;
  return false;
}

export type ExternalUrlValidation = { ok: true } | { ok: false; reason: "invalid" | "insecure" };

/**
 * 校验外部链接（AP-07）：总长 ≤ 512、无空白与控制字符、无内嵌账密；
 * 允许 https://，仅对 localhost / 回环 / .local / .internal 允许 http://；
 * 其余协议（如 javascript:、data:、ftp:）或公网明文 http:// 判为 insecure（400 portal_insecure_entry_url）。
 */
export function validateExternalUrl(raw: string): ExternalUrlValidation {
  if (raw.length === 0 || raw.length > LIMITS.externalUrlMax) {
    return { ok: false, reason: "invalid" };
  }
  if (/[\p{Cc}\u{2028}\u{2029}\s]/u.test(raw)) {
    return { ok: false, reason: "invalid" };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "insecure" };
  }
  if (parsed.hostname === "") return { ok: false, reason: "invalid" };
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "invalid" };
  }
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd >= 0) {
    const afterScheme = raw.slice(schemeEnd + 3);
    const boundary = afterScheme.search(/[/?#]/);
    const authority = boundary < 0 ? afterScheme : afterScheme.slice(0, boundary);
    if (authority.includes("@")) return { ok: false, reason: "invalid" };
  }
  if (parsed.protocol === "http:" && !isLocalOrPrivateSuffixHost(parsed.hostname)) {
    return { ok: false, reason: "insecure" };
  }
  return { ok: true };
}

/** 外部地址是否属于不安全链接（公网明文 http:// 或非 http/https 协议，AP-07）。 */
export function isInsecureExternalUrl(raw: string): boolean {
  const checked = validateExternalUrl(raw);
  return !checked.ok && checked.reason === "insecure";
}

export type EntryValidation =
  | { ok: true }
  | { ok: false; kind: "invalid"; field: string; message: string }
  | { ok: false; kind: "subpath_reserved"; segment: string }
  | { ok: false; kind: "insecure_entry_url" };

/** 写入口前的完整规则校验（AP-02、AP-06、AP-07；2026-12-11 T-0123 支持可选 category）。 */
export function validateEntryConfig(
  input: Omit<EntryConfigLike, "category"> & { category?: string | undefined },
): EntryValidation {
  if (input.category !== undefined) {
    const category = validateCategory(input.category);
    if (!category.ok) {
      return {
        ok: false,
        kind: "invalid",
        field: "category",
        message: category.message,
      };
    }
  }
  if (codepoints(input.description) > LIMITS.descriptionMax) {
    return {
      ok: false,
      kind: "invalid",
      field: "description",
      message: `简介最多 ${String(LIMITS.descriptionMax)} 个码点`,
    };
  }
  if (
    !Number.isInteger(input.sortOrder) ||
    input.sortOrder < LIMITS.sortOrderMin ||
    input.sortOrder > LIMITS.sortOrderMax
  ) {
    return {
      ok: false,
      kind: "invalid",
      field: "sortOrder",
      message: `排序权重必须是 ${String(LIMITS.sortOrderMin)} 到 ${String(LIMITS.sortOrderMax)} 之间的整数`,
    };
  }
  if (!isAllowedIcon(input.icon)) {
    return { ok: false, kind: "invalid", field: "icon", message: "图标不在允许的集合内" };
  }
  if (input.entryMode === "subpath") {
    if (input.externalUrl !== "") {
      return {
        ok: false,
        kind: "invalid",
        field: "externalUrl",
        message: "子路径模式下外部链接必须为空",
      };
    }
    const subpath = validateSubpath(input.subpath);
    if (!subpath.ok) {
      return subpath.reason === "reserved"
        ? { ok: false, kind: "subpath_reserved", segment: subpath.segment }
        : { ok: false, kind: "invalid", field: "subpath", message: "子路径格式不合法" };
    }
    return { ok: true };
  }
  if (input.subpath !== "") {
    return {
      ok: false,
      kind: "invalid",
      field: "subpath",
      message: "外部链接模式下子路径必须为空",
    };
  }
  const url = validateExternalUrl(input.externalUrl);
  if (!url.ok) {
    return url.reason === "insecure"
      ? { ok: false, kind: "insecure_entry_url" }
      : { ok: false, kind: "invalid", field: "externalUrl", message: "外部链接格式不合法" };
  }
  return { ok: true };
}

/**
 * 解析最终入口地址（AP-05、AP-08）：
 * subpath 模式一律拼成 `/<生效子路径>/`；external 模式仅在地址通过安全校验时透出，
 * 若历史落库了不合法或不安全地址则回退到 `/<slug>/`，绝不透出不安全链接。
 */
export function resolveEntryUrl(
  slug: string,
  config: Pick<EntryConfigLike, "entryMode" | "subpath" | "externalUrl">,
): string {
  const fallback = `/${slug.toLowerCase()}/`;
  if (config.entryMode === "external") {
    return validateExternalUrl(config.externalUrl).ok ? config.externalUrl : fallback;
  }
  if (config.subpath !== "" && !validateSubpath(config.subpath).ok) return fallback;
  return `/${effectiveSubpathOf(slug, config.subpath)}/`;
}

/** 比较两份入口配置八个字段是否完全一致（AP-10；2026-12-11 T-0123 含规整后的 category：原值重发不写库不发事件）。 */
export function sameEntryConfig(left: EntryConfigLike, right: EntryConfigLike): boolean {
  return (
    left.entryMode === right.entryMode &&
    left.subpath === right.subpath &&
    left.externalUrl === right.externalUrl &&
    left.icon === right.icon &&
    left.description === right.description &&
    left.category === right.category &&
    left.published === right.published &&
    left.sortOrder === right.sortOrder
  );
}

/** 零访问覆盖告警判定（AP-09；2026-12-10 T-0115 扩展 directUserCount）：已部署上线且访问组与直接访问用户均为 0。 */
export function zeroGroupWarningOf(
  deployed: boolean,
  groupCount: number,
  directUserCount = 0,
): boolean {
  return deployed && groupCount === 0 && directUserCount === 0;
}

const compareAscii = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** 用户大厅排序：sortOrder 升序，再按 slug 升序（规格「路由与总则」）。 */
export function compareUserApps(
  left: { sortOrder: number; slug: string },
  right: { sortOrder: number; slug: string },
): number {
  return left.sortOrder - right.sortOrder || compareAscii(left.slug, right.slug);
}

/** 生产管理台排序：已部署在前，同组内按 sortOrder 升序、再按 slug 升序（规格「路由与总则」）。 */
export function compareAdminApps(
  left: { deployed: boolean; entry: { sortOrder: number }; slug: string },
  right: { deployed: boolean; entry: { sortOrder: number }; slug: string },
): number {
  return (
    Number(right.deployed) - Number(left.deployed) ||
    left.entry.sortOrder - right.entry.sortOrder ||
    compareAscii(left.slug, right.slug)
  );
}
