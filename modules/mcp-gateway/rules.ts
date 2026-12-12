import type { OntologyObjectType, OntologyToolMutability } from "@nexus/ontology";
import {
  builtinCredentialInspection,
  mergeInspectionHits,
  type McpGatewayInspection,
  type McpInspectionHit,
} from "./credential-rules.ts";

/**
 * 统一 Skill & MCP 网关纯函数规则层（2026-12-11 T-0127，设计 §3.1 & §3.4）：
 * - slug 规范化（强制小写、匹配 /^[a-z0-9][a-z0-9_-]{0,39}$/ 且严禁含连续双下划线 `__`）；
 * - `<serverSlug>__<toolName>` 工具命名空间无歧义单射编解码；
 * - 认证头名称白名单/黑名单、受控 stdio 命令/参数/透传环境名校验；
 * - 两级确定性能力聚合（同 slug 工程专属覆盖全局可信模板，按 slug 字典序稳定输出）。
 * 零数据库与 I/O 依赖（严守铁律 5）。
 */

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const AUTH_HEADER_PATTERN = /^[A-Za-z][A-Za-z0-9-]{1,63}$/;
export const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
export const TOOL_NAMESPACE_SEP = "__";

export const TITLE_MAX_CODEPOINTS = 80;
export const DESCRIPTION_MAX_CODEPOINTS = 300;
export const SKILL_CONTENT_MAX_BYTES = 65_536;
export const SECRET_VALUE_MAX_CHARS = 4_096;
export const STDIO_CMD_ARG_MAX_CHARS = 1_024;
export const STDIO_ARGS_MAX = 32;
export const STDIO_ENV_NAMES_MAX = 32;
export const TOKEN_NAME_MAX_CODEPOINTS = 64;

export const ZERO_PROJECT_ID = "00000000-0000-4000-8000-000000000000";

const FORBIDDEN_AUTH_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "proxy-authorization",
  "proxy-authenticate",
  "cookie",
  "set-cookie",
  "origin",
  "referer",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-nexus-project-id",
  "x-request-id",
]);

/** Unicode 码点计数。 */
export function codepointLength(value: string): number {
  return [...value].length;
}

/** 是否包含 ASCII 控制字符（0x00..0x1f 或 0x7f）。 */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 校验并规范化短名 slug：trim + toLowerCase，禁连续双下划线 `__`。 */
export function normalizeSlug(
  raw: string,
): { ok: true; slug: string } | { ok: false; reason: string } {
  const slug = raw.trim().toLowerCase();
  if (slug.includes(TOOL_NAMESPACE_SEP)) {
    return {
      ok: false,
      reason: "短名 slug 不得包含连续双下划线 '__'（保留作 MCP 工具命名空间分隔符）",
    };
  }
  if (!SLUG_PATTERN.test(slug)) {
    return {
      ok: false,
      reason:
        "短名 slug 须以小写字母或数字开头，仅含小写字母、数字、短横线或单下划线（1..40 字符）",
    };
  }
  return { ok: true, slug };
}

/** 校验认证头名称：空串允许，非空须符合 HTTP Header 语法且不在逐跳/路由敏感头黑名单中。 */
export function validateAuthHeaderName(
  rawName: string | undefined,
  hasSecret: boolean,
): { ok: true; headerName: string } | { ok: false; reason: string } {
  const trimmed = (rawName ?? "").trim();
  if (trimmed === "") {
    return { ok: true, headerName: hasSecret ? "Authorization" : "" };
  }
  if (!AUTH_HEADER_PATTERN.test(trimmed)) {
    return { ok: false, reason: "认证请求头名称须为 2..64 位合法 HTTP Header 标识符" };
  }
  if (FORBIDDEN_AUTH_HEADERS.has(trimmed.toLowerCase())) {
    return { ok: false, reason: `禁止将受保护的传输/路由头「${trimmed}」用作上游认证头` };
  }
  return { ok: true, headerName: trimmed };
}

/** 校验全局受控 stdio 配置（仅系统管理员可写）。 */
export function validateStdioConfig(input: {
  command?: string | undefined;
  args?: readonly string[] | undefined;
  envNames?: readonly string[] | undefined;
}):
  | { ok: true; command: string; args: string[]; envNames: string[] }
  | { ok: false; reason: string } {
  const command = (input.command ?? "").trim();
  if (command === "" || command.length > STDIO_CMD_ARG_MAX_CHARS || hasControlChar(command)) {
    return { ok: false, reason: "stdio 命令须为 1..1024 个字符且不含控制字符" };
  }
  if (builtinCredentialInspection(command, "in", ZERO_PROJECT_ID).hits.length > 0) {
    return { ok: false, reason: "stdio 命令不得内嵌硬编码凭据" };
  }
  const rawArgs = input.args ?? [];
  if (rawArgs.length > STDIO_ARGS_MAX) {
    return { ok: false, reason: `stdio 参数至多 ${String(STDIO_ARGS_MAX)} 项` };
  }
  const args: string[] = [];
  for (const arg of rawArgs) {
    if (arg.length < 1 || arg.length > STDIO_CMD_ARG_MAX_CHARS || hasControlChar(arg)) {
      return { ok: false, reason: "stdio 每个参数须为 1..1024 个字符且不含控制字符" };
    }
    if (builtinCredentialInspection(arg, "in", ZERO_PROJECT_ID).hits.length > 0) {
      return { ok: false, reason: "stdio 参数不得内嵌硬编码凭据，请改用环境变量名透传" };
    }
    args.push(arg);
  }
  const rawEnv = input.envNames ?? [];
  if (rawEnv.length > STDIO_ENV_NAMES_MAX) {
    return { ok: false, reason: `透传环境变量名至多 ${String(STDIO_ENV_NAMES_MAX)} 项` };
  }
  const seen = new Set<string>();
  for (const envName of rawEnv) {
    if (!ENV_NAME_PATTERN.test(envName) || envName.startsWith("NEXUS_")) {
      return { ok: false, reason: "透传环境变量名须为大写标识符且不得以 NEXUS_ 开头" };
    }
    if (seen.has(envName)) {
      return { ok: false, reason: `透传环境变量名「${envName}」重复` };
    }
    seen.add(envName);
  }
  return { ok: true, command, args, envNames: [...seen].sort() };
}

/** 构造带服务短名命名空间的外部工具名：`<serverSlug>__<toolName>`。 */
export function formatNamespacedToolName(serverSlug: string, rawToolName: string): string {
  return `${serverSlug}${TOOL_NAMESPACE_SEP}${rawToolName}`;
}

/** 按首个 `__` 无歧义拆解聚合工具名为 `(serverSlug, rawToolName)`（即使上游工具名本身含 `__` 亦 100% 单射）。 */
export function parseNamespacedToolName(
  namespacedName: string,
): { serverSlug: string; rawToolName: string } | undefined {
  const idx = namespacedName.indexOf(TOOL_NAMESPACE_SEP);
  if (idx <= 0) return undefined;
  const serverSlug = namespacedName.slice(0, idx);
  const rawToolName = namespacedName.slice(idx + TOOL_NAMESPACE_SEP.length);
  if (rawToolName === "" || !SLUG_PATTERN.test(serverSlug)) return undefined;
  return { serverSlug, rawToolName };
}

/**
 * 同步校验 Skill 的 title、description 与 contentMarkdown 是否命中敏感凭据：
 * 同时过注入的 inspect 与内置九类凭据纯函数兜底，命中即返回非空 hits 供 422 拦截。
 */
export function inspectSkillFields(
  fields: { title: string; description: string; contentMarkdown: string },
  inspect: McpGatewayInspection,
  projectId: string,
): { blocked: boolean; hits: McpInspectionHit[] } {
  const collected: McpInspectionHit[] = [];
  let blocked = false;
  for (const text of [fields.title, fields.description, fields.contentMarkdown]) {
    if (text === "") continue;
    const primary = inspect(text, "in", projectId);
    const fallback = builtinCredentialInspection(text, "in", projectId);
    if (primary.verdict !== "passed" || primary.hits.length > 0) {
      blocked = true;
      collected.push(...primary.hits);
    } else if (fallback.verdict !== "passed" || fallback.hits.length > 0) {
      blocked = true;
      collected.push(...fallback.hits);
    }
  }
  return { blocked, hits: mergeInspectionHits(collected) };
}

export function normalizeTargetObjectTypes(
  raw: readonly OntologyObjectType[] | undefined,
): OntologyObjectType[] {
  if (raw === undefined || raw.length === 0) return [];
  return [...new Set(raw)];
}

export interface MergeableSkillInput {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly contentMarkdown: string;
  readonly mutability?: OntologyToolMutability | undefined;
  readonly targetObjectTypes?: readonly OntologyObjectType[] | undefined;
  readonly enabled: boolean;
}

export interface EffectiveSkillItem {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly contentMarkdown: string;
  readonly mutability: OntologyToolMutability;
  readonly targetObjectTypes: readonly OntologyObjectType[];
  readonly sourceScope: "global" | "project";
  readonly overridesGlobal: boolean;
}

export interface MergeableServerInput {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly transport: "http" | "stdio";
  readonly url: string;
  readonly authHeaderName: string;
  readonly secretCipher: string;
  readonly secretMask: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly envNames: readonly string[];
  readonly mutability?: OntologyToolMutability | undefined;
  readonly targetObjectTypes?: readonly OntologyObjectType[] | undefined;
  readonly enabled: boolean;
}

export interface EffectiveServerInternal extends Omit<
  MergeableServerInput,
  "enabled" | "mutability" | "targetObjectTypes"
> {
  readonly mutability: OntologyToolMutability;
  readonly targetObjectTypes: readonly OntologyObjectType[];
  readonly sourceScope: "global" | "project";
  readonly overridesGlobal: boolean;
}

/** 合并工程已绑定启用的全局 Skill 与工程自定义启用 Skill：同 slug 工程专属覆盖全局，按 slug 升序。 */
export function mergeEffectiveSkills(
  boundGlobalSkills: readonly MergeableSkillInput[],
  projectSkills: readonly MergeableSkillInput[],
): EffectiveSkillItem[] {
  const bySlug = new Map<string, EffectiveSkillItem>();
  for (const g of boundGlobalSkills) {
    if (!g.enabled) continue;
    const key = g.slug.toLowerCase();
    bySlug.set(key, {
      id: g.id,
      slug: key,
      title: g.title,
      description: g.description,
      contentMarkdown: g.contentMarkdown,
      mutability: g.mutability ?? "read_only",
      targetObjectTypes: normalizeTargetObjectTypes(g.targetObjectTypes),
      sourceScope: "global",
      overridesGlobal: false,
    });
  }
  for (const p of projectSkills) {
    if (!p.enabled) continue;
    const key = p.slug.toLowerCase();
    const overridesGlobal = bySlug.has(key);
    bySlug.set(key, {
      id: p.id,
      slug: key,
      title: p.title,
      description: p.description,
      contentMarkdown: p.contentMarkdown,
      mutability: p.mutability ?? "read_only",
      targetObjectTypes: normalizeTargetObjectTypes(p.targetObjectTypes),
      sourceScope: "project",
      overridesGlobal,
    });
  }
  return [...bySlug.values()].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

/** 合并工程已绑定启用的全局 MCP 与工程自定义启用 HTTP MCP：同 slug 工程专属覆盖全局，按 slug 升序。 */
export function mergeEffectiveServers(
  boundGlobalServers: readonly MergeableServerInput[],
  projectServers: readonly MergeableServerInput[],
): EffectiveServerInternal[] {
  const bySlug = new Map<string, EffectiveServerInternal>();
  for (const g of boundGlobalServers) {
    if (!g.enabled) continue;
    const key = g.slug.toLowerCase();
    bySlug.set(key, {
      id: g.id,
      slug: key,
      title: g.title,
      description: g.description,
      transport: g.transport,
      url: g.url,
      authHeaderName: g.authHeaderName,
      secretCipher: g.secretCipher,
      secretMask: g.secretMask,
      command: g.command,
      args: [...g.args],
      envNames: [...g.envNames],
      mutability: g.mutability ?? "reversible_write",
      targetObjectTypes: normalizeTargetObjectTypes(g.targetObjectTypes),
      sourceScope: "global",
      overridesGlobal: false,
    });
  }
  for (const p of projectServers) {
    if (!p.enabled) continue;
    const key = p.slug.toLowerCase();
    const overridesGlobal = bySlug.has(key);
    bySlug.set(key, {
      id: p.id,
      slug: key,
      title: p.title,
      description: p.description,
      transport: p.transport,
      url: p.url,
      authHeaderName: p.authHeaderName,
      secretCipher: p.secretCipher,
      secretMask: p.secretMask,
      command: p.command,
      args: [...p.args],
      envNames: [...p.envNames],
      mutability: p.mutability ?? "reversible_write",
      targetObjectTypes: normalizeTargetObjectTypes(p.targetObjectTypes),
      sourceScope: "project",
      overridesGlobal,
    });
  }
  return [...bySlug.values()].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}
