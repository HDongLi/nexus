import type { ApiFailure, paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import {
  explainFailure,
  type Explanation,
  type FailureDetails,
  type InspectionHit,
} from "./failure.ts";

/**
 * 统一 Skill & MCP 反向代理安全网关纯函数与契约派生类型（2026-12-11 T-0128，设计 §7.1–§7.2；严守单文件 ≤ 300 行）。
 */

export type CatalogResponse = NonNullable<
  paths["/api/v1/mcp-gateway/catalog"]["get"]["responses"][200]
>["content"]["application/json"];
export type GlobalSkill = CatalogResponse["skills"][number];
export type GlobalMcpServer = CatalogResponse["servers"][number];
export type McpToolMutability = GlobalMcpServer["mutability"];
export type McpTargetObjectType = GlobalMcpServer["targetObjectTypes"][number];

export type ProjectCapabilities = NonNullable<
  paths["/api/v1/mcp-gateway/projects/{projectId}"]["get"]["responses"][200]
>["content"]["application/json"];
export type ProjectSkill = ProjectCapabilities["customSkills"][number];
export type ProjectMcpServer = ProjectCapabilities["customServers"][number];
export type EffectiveSkill = ProjectCapabilities["effective"]["skills"][number];
export type EffectiveMcpServer = ProjectCapabilities["effective"]["servers"][number];

export type McpGatewayToken = NonNullable<
  paths["/api/v1/mcp-gateway/projects/{projectId}/tokens"]["get"]["responses"][200]
>["content"]["application/json"]["tokens"][number];
export type IssuedMcpGatewayToken = NonNullable<
  paths["/api/v1/mcp-gateway/projects/{projectId}/tokens"]["post"]["responses"][201]
>["content"]["application/json"];

export type CreateSkillBody = NonNullable<
  paths["/api/v1/mcp-gateway/catalog/skills"]["post"]["requestBody"]
>["content"]["application/json"];
export type UpdateSkillBody = NonNullable<
  paths["/api/v1/mcp-gateway/catalog/skills/{skillId}"]["patch"]["requestBody"]
>["content"]["application/json"];
export type CreateGlobalServerBody = NonNullable<
  paths["/api/v1/mcp-gateway/catalog/servers"]["post"]["requestBody"]
>["content"]["application/json"];
export type UpdateGlobalServerBody = NonNullable<
  paths["/api/v1/mcp-gateway/catalog/servers/{serverId}"]["patch"]["requestBody"]
>["content"]["application/json"];
export type CreateProjectServerBody = NonNullable<
  paths["/api/v1/mcp-gateway/projects/{projectId}/servers"]["post"]["requestBody"]
>["content"]["application/json"];
export type UpdateProjectServerBody = NonNullable<
  paths["/api/v1/mcp-gateway/projects/{projectId}/servers/{serverId}"]["patch"]["requestBody"]
>["content"]["application/json"];
export type SetProjectBindingsBody = NonNullable<
  paths["/api/v1/mcp-gateway/projects/{projectId}/bindings"]["put"]["requestBody"]
>["content"]["application/json"];
export type CreateTokenBody = NonNullable<
  paths["/api/v1/mcp-gateway/projects/{projectId}/tokens"]["post"]["requestBody"]
>["content"]["application/json"];

export type McpGatewayTab = "project" | "catalog";

export interface McpGatewaySearch {
  project?: string;
}

export function parseMcpGatewaySearch(search: Record<string, unknown>): McpGatewaySearch {
  const raw = typeof search.project === "string" ? search.project.trim() : "";
  return raw === "" ? {} : { project: raw };
}

export const TOKEN_PLACEHOLDER = "<在此粘贴已签发的 nxgw_ 令牌>";

export const TOKEN_EXPIRY_PRESETS = [
  { value: "30d", label: "30 天" },
  { value: "90d", label: "90 天" },
  { value: "7d", label: "7 天" },
  { value: "never", label: "永不过期" },
] as const;

export type TokenExpiryPreset = (typeof TOKEN_EXPIRY_PRESETS)[number]["value"];

const DAY_MS = 86_400_000;

export function resolveTokenExpiresAt(
  preset: TokenExpiryPreset,
  nowMs: number = Date.now(),
): string | null {
  if (preset === "never") return null;
  const days = preset === "7d" ? 7 : preset === "90d" ? 90 : 30;
  return new Date(nowMs + days * DAY_MS).toISOString();
}

/** 生成标准 mcpServers HTTP JSON-RPC 接入配置片段（设计 §7.1.2）。 */
export function buildMcpServersJsonSnippet(input: {
  origin: string;
  projectSlug: string;
  tokenSecret?: string | null | undefined;
}): string {
  const cleanOrigin = input.origin.trim().replace(/\/+$/, "");
  const cleanSlug = input.projectSlug.trim().toLowerCase() || "project";
  const secret =
    input.tokenSecret !== undefined && input.tokenSecret !== null && input.tokenSecret.trim() !== ""
      ? input.tokenSecret.trim()
      : TOKEN_PLACEHOLDER;
  const payload = {
    mcpServers: {
      [`nexus-${cleanSlug}`]: {
        type: "http",
        url: `${cleanOrigin}/api/v1/mcp-gateway/rpc`,
        headers: {
          Authorization: `Bearer ${secret}`,
        },
      },
    },
  };
  return JSON.stringify(payload, null, 2);
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function validateGatewaySlug(
  raw: string,
): { ok: true; slug: string } | { ok: false; message: string } {
  const slug = raw.trim().toLowerCase();
  if (slug === "") return { ok: false, message: "请填写短名（slug）。" };
  if (slug.includes("__")) {
    return { ok: false, message: "短名不得包含连续双下划线 '__'（保留作工具命名空间分隔符）。" };
  }
  if (!SLUG_RE.test(slug)) {
    return {
      ok: false,
      message: "短名须以小写字母或数字开头，仅含小写字母、数字、短横线或单下划线（1..40 字符）。",
    };
  }
  return { ok: true, slug };
}

export function parseSkillDraft(draft: {
  slug: string;
  title: string;
  description: string;
  contentMarkdown: string;
  enabled: boolean;
  mutability?: McpToolMutability | undefined;
  targetObjectTypes?: readonly McpTargetObjectType[] | undefined;
}): { ok: true; value: CreateSkillBody } | { ok: false; message: string } {
  const slugCheck = validateGatewaySlug(draft.slug);
  if (!slugCheck.ok) return slugCheck;
  const title = draft.title.trim();
  if (title === "" || [...title].length > 80) {
    return { ok: false, message: "标题长度须在 1 到 80 个字符之间。" };
  }
  const description = draft.description.trim();
  if ([...description].length > 300) {
    return { ok: false, message: "简介至多 300 个字符。" };
  }
  if (draft.contentMarkdown.trim() === "") {
    return { ok: false, message: "请填写 SKILL.md 规约正文。" };
  }
  return {
    ok: true,
    value: {
      slug: slugCheck.slug,
      title,
      description,
      contentMarkdown: draft.contentMarkdown,
      enabled: draft.enabled,
      ...(draft.mutability === undefined ? {} : { mutability: draft.mutability }),
      ...(draft.targetObjectTypes === undefined
        ? {}
        : { targetObjectTypes: [...new Set(draft.targetObjectTypes)] }),
    },
  };
}

export function parseTokenIssueDraft(
  draft: { name: string; rateLimitInput: string; expiryPreset: TokenExpiryPreset },
  nowMs: number = Date.now(),
): { ok: true; value: CreateTokenBody } | { ok: false; message: string } {
  const name = draft.name.trim();
  if (name === "" || [...name].length > 64) {
    return { ok: false, message: "请填写令牌名称（1..64 个字符）。" };
  }
  const rate = Number(draft.rateLimitInput.trim());
  if (!Number.isInteger(rate) || rate < 1 || rate > 1000) {
    return { ok: false, message: "每分钟限频须为 1 到 1000 之间的整数。" };
  }
  return {
    ok: true,
    value: {
      name,
      rateLimitPerMinute: rate,
      expiresAt: resolveTokenExpiresAt(draft.expiryPreset, nowMs),
    },
  };
}

export function splitLinesList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

export function splitEnvNamesList(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

export function effectiveSourceBadgeOf(item: {
  sourceScope: "global" | "project";
  overridesGlobal: boolean;
}): { tone: StatusTone; label: string } {
  if (item.sourceScope === "global") return { tone: "ok", label: "全局可信" };
  if (item.overridesGlobal) return { tone: "warn", label: "工程专属覆盖" };
  return { tone: "neutral", label: "工程专属" };
}

const HIT_LABELS: Readonly<Record<string, string>> = {
  "private-key-block": "私钥块",
  "openai-key": "OpenAI 密钥",
  "anthropic-key": "Anthropic 密钥",
  "github-token": "GitHub 令牌",
  "aws-access-key": "AWS 访问密钥",
  jwt: "JWT 令牌",
  "named-secret": "命名密钥赋值",
};

function formatCredentialHits(hits: readonly InspectionHit[] | undefined): string {
  if (hits === undefined || hits.length === 0) return "";
  const formatted = hits.map((hit) => {
    const label = HIT_LABELS[hit.type];
    const name = label !== undefined ? `${label} (${hit.type})` : hit.type;
    return `${name} × ${String(hit.count)}`;
  });
  return `命中凭据类型：${formatted.join("、")}。`;
}

export function explainMcpGatewayFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  switch (failure.code) {
    case "mcp_gateway_skill_credential_blocked": {
      const hitsNote = formatCredentialHits(details.hits);
      return {
        title: "凭据安检拦截：检测到疑似硬编码凭据",
        detail: `${hitsNote}${hitsNote === "" ? "" : " "}请移除私钥或令牌后再保存；当前草稿已保留。`,
        requestId: failure.requestId,
      };
    }
    case "mcp_gateway_ssrf_blocked":
      return {
        title: "远端地址被 SSRF 安全策略拦截",
        detail:
          failure.message.trim() ||
          "禁止指向云元数据地址（169.254.169.254）、未授权内网或危险端点。",
        requestId: failure.requestId,
      };
    case "mcp_gateway_slug_taken":
      return { title: "短名已被占用", detail: "当前作用域下已存在相同短名，请换一个短名再试。" };
    case "mcp_gateway_token_name_taken":
      return { title: "令牌名称已被占用", detail: "本工程下已存在同名令牌，请换一个名称再试。" };
    case "mcp_gateway_forbidden":
      return {
        title: "权限不够",
        detail: "只有系统管理员或本工程管理员可以管理工程能力与网关令牌。",
      };
    case "invalid_request": {
      const issueText =
        details.issues !== undefined && details.issues.length > 0
          ? details.issues.map((i) => i.message).join("；")
          : failure.message.trim() || "请检查输入内容格式。";
      return { title: "提交的内容不合法", detail: issueText, requestId: failure.requestId };
    }
    default:
      return explainFailure(failure, details);
  }
}
