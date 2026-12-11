import type { ApiFailure } from "@nexus/api-client";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";
import {
  DEFAULT_ENTRY_CONFIG,
  PORTAL_ICON_OPTIONS,
  PORTAL_LIMITS,
  codepointLength,
  type AppEntryConfig,
  type EntryMode,
} from "./portal.ts";

/**
 * 生产管理台入口元数据表单草稿、校验预览与专属错误翻译（AP-02、AP-06、AP-07；2026-12-11 T-0124 从 portal.ts 拆出）。
 */
export const RESERVED_SUBPATHS: readonly string[] =
  "api git assets login logout signin signin-oidc apps prod feedback my-feedback projects sessions servers data-map receipts people groups settings access-tokens backups ai-gateway".split(
    " ",
  );

const RESERVED_SUBPATH_SET: ReadonlySet<string> = new Set(RESERVED_SUBPATHS);
const SUBPATH_PATTERN = /^[a-z0-9][a-z0-9/_-]{0,127}$/;
const ALLOWED_ICON_SET: ReadonlySet<string> = new Set(
  PORTAL_ICON_OPTIONS.map((option) => option.value),
);

export interface EntryDraft {
  entryMode: EntryMode;
  subpath: string;
  externalUrl: string;
  icon: string;
  description: string;
  category: string;
  published: boolean;
  sortOrderText: string;
}

export interface EntryFieldErrors {
  subpath?: string;
  externalUrl?: string;
  icon?: string;
  description?: string;
  category?: string;
  sortOrder?: string;
}

export function draftFromEntry(entry: AppEntryConfig): EntryDraft {
  return {
    entryMode: entry.entryMode,
    subpath: entry.subpath,
    externalUrl: entry.externalUrl,
    icon: entry.icon,
    description: entry.description,
    category: entry.category,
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

export function categoryErrorOf(raw: string): string | undefined {
  if (/[\p{Cc}\u{2028}\u{2029}]/u.test(raw)) {
    return "业务域分组不能包含控制字符或换行符。";
  }
  if (codepointLength(raw.trim()) > PORTAL_LIMITS.categoryMax) {
    return `业务域分组最多 ${String(PORTAL_LIMITS.categoryMax)} 字。`;
  }
  return undefined;
}

export type ParseDraftResult =
  | { ok: true; value: AppEntryConfig }
  | { ok: false; errors: EntryFieldErrors };

/** 校验并规整入口表单草稿为严格八键的 AppEntryConfig（AP-02、AP-06、AP-07）。 */
export function parseEntryDraft(draft: EntryDraft): ParseDraftResult {
  const errors: EntryFieldErrors = {};
  if (!ALLOWED_ICON_SET.has(draft.icon)) errors.icon = "图标不在允许的集合内。";
  if (codepointLength(draft.description) > PORTAL_LIMITS.descriptionMax) {
    errors.description = `简介最多 ${String(PORTAL_LIMITS.descriptionMax)} 字。`;
  }
  const categoryProblem = categoryErrorOf(draft.category);
  if (categoryProblem !== undefined) errors.category = categoryProblem;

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
      category: draft.category.trim(),
      published: draft.published,
      sortOrder,
    },
  };
}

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
