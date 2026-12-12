import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type {
  AdapterKind,
  DiscoveredSkill,
  OpenhandsProjectCapabilities,
  ResolvedMcpEntry,
} from "./adapter.ts";
import {
  ASSISTANT_SKILLS_MAX,
  TASK_NAME_PATTERN,
  type McpServerConfig,
} from "./assistant-rules.ts";

/**
 * 仓库技能自动识别与 MCP 内存解析（2026-12-10 T-0113 设计 1A §5.2；2026-12-11 T-0127 扩统一能力网关合并）：
 * 1. 异步扫描工作目录根 AGENTS.md（≤ 128 KiB）与 .agents/skills/<skillName>/SKILL.md（≤ 64 KiB，至多 32 项）；
 * 2. 所有读取必先经 realpath 校验目标真实路径严格位于工作目录根内，阻断符号链接越界读取宿主机文件；
 * 3. 严禁扫描或自动加载工程仓库内的 .mcp.json 或任何可执行钩子——MCP 唯一合法来源是系统管理员写入
 *    assistants.mcp_servers 的受控条目与平台统一网关解析的工程生效条目。
 */

export type { DiscoveredSkill, OpenhandsProjectCapabilities, ResolvedMcpEntry };

export const AGENTS_MD_MAX_BYTES = 128 * 1024;
export const SKILL_MD_MAX_BYTES = 64 * 1024;

export interface ResolvedLlmConfig {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly env: Readonly<Record<string, string>>;
}

function isStrictlyInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

async function readContainedUtf8(
  rootReal: string,
  candidatePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  const targetReal = await realpath(candidatePath).catch(() => undefined);
  if (targetReal === undefined || !isStrictlyInsideRoot(rootReal, targetReal)) return undefined;
  const info = await stat(targetReal).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size > maxBytes) return undefined;
  const bytes = await readFile(targetReal).catch(() => undefined);
  if (bytes === undefined || bytes.byteLength > maxBytes) return undefined;
  return bytes.toString("utf8");
}

/**
 * 扫描当前工作目录（.workspaces/<id> 或 .sandboxes/<projectId>/<task>）内的声明式技能文本。
 * 绝不读取 .mcp.json。若 allowlist 非空，仅挂载白名单内匹配的技能目录（根 AGENTS.md 始终保留）。
 */
export async function discoverWorkspaceSkills(
  cwd: string | undefined,
  allowlist?: readonly string[] | undefined,
): Promise<DiscoveredSkill[]> {
  if (cwd === undefined || cwd === "") return [];
  const rootReal = await realpath(cwd).catch(() => undefined);
  if (rootReal === undefined) return [];

  const discovered: DiscoveredSkill[] = [];
  const agentsMd = await readContainedUtf8(rootReal, join(cwd, "AGENTS.md"), AGENTS_MD_MAX_BYTES);
  if (agentsMd !== undefined) {
    discovered.push({
      name: "AGENTS.md",
      source: "agents_md",
      path: "AGENTS.md",
      content: agentsMd,
    });
  }

  const skillsDir = join(cwd, ".agents", "skills");
  const skillsDirReal = await realpath(skillsDir).catch(() => undefined);
  if (skillsDirReal === undefined || !isStrictlyInsideRoot(rootReal, skillsDirReal)) {
    return discovered;
  }

  const entries = await readdir(skillsDirReal, { withFileTypes: true }).catch(() => []);
  const allowSet =
    allowlist !== undefined && allowlist.length > 0 ? new Set<string>(allowlist) : undefined;
  const names = entries
    .map((entry) => entry.name)
    .filter(
      (name) => TASK_NAME_PATTERN.test(name) && (allowSet === undefined || allowSet.has(name)),
    )
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  let skillCount = 0;
  for (const skillName of names) {
    if (skillCount >= ASSISTANT_SKILLS_MAX) break;
    const content = await readContainedUtf8(
      rootReal,
      join(skillsDirReal, skillName, "SKILL.md"),
      SKILL_MD_MAX_BYTES,
    );
    if (content === undefined) continue;
    discovered.push({
      name: skillName,
      source: "skill_md",
      path: `.agents/skills/${skillName}/SKILL.md`,
      content,
    });
    skillCount += 1;
  }
  return discovered;
}

function resolveNamedEnv(
  fixed: Readonly<Record<string, string>> | undefined,
  envNames: readonly string[] | undefined,
  platformEnv: NodeJS.ProcessEnv,
  warn?: ((info: Record<string, unknown>, message: string) => void) | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (fixed !== undefined) {
    for (const [key, value] of Object.entries(fixed)) {
      if (!key.startsWith("NEXUS_")) out[key] = value;
    }
  }
  const missing: string[] = [];
  for (const name of envNames ?? []) {
    if (name.startsWith("NEXUS_")) continue;
    const value = platformEnv[name];
    if (value === undefined) missing.push(name);
    else out[name] = value;
  }
  if (missing.length > 0) {
    warn?.({ names: missing }, "按名字透传的环境变量在平台的环境里找不到，跳过了");
  }
  return out;
}

/** 组装发往常驻 OpenHands 服务的模型路由配置（不传平台自有 DATABASE_URL 等变量，严守 A-26）。 */
export function resolveOpenhandsLlmConfig(input: {
  model: string;
  effort: string;
  env?: Readonly<Record<string, string>> | undefined;
  envNames?: readonly string[] | undefined;
  platformEnv?: NodeJS.ProcessEnv | undefined;
  warn?: ((info: Record<string, unknown>, message: string) => void) | undefined;
}): ResolvedLlmConfig {
  const platform = input.platformEnv ?? process.env;
  return {
    ...(input.model === "" ? {} : { model: input.model }),
    ...(input.effort === "" ? {} : { effort: input.effort }),
    env: resolveNamedEnv(input.env, input.envNames, platform, input.warn),
  };
}

/** 仅解析系统管理员配置在 assistants.mcp_servers 的受控 MCP 条目；probe 工具全关时回空数组。 */
export function resolveOpenhandsMcpConfig(input: {
  mcpServers: readonly McpServerConfig[] | undefined;
  kind: AdapterKind;
  platformEnv?: NodeJS.ProcessEnv | undefined;
  warn?: ((info: Record<string, unknown>, message: string) => void) | undefined;
}): ResolvedMcpEntry[] {
  if (input.kind === "probe" || input.mcpServers === undefined || input.mcpServers.length === 0) {
    return [];
  }
  const platform = input.platformEnv ?? process.env;
  const out: ResolvedMcpEntry[] = [];
  for (const server of input.mcpServers) {
    if (server.transport === "stdio") {
      out.push({
        name: server.name,
        transport: "stdio",
        command: server.command,
        args: server.args === undefined ? [] : [...server.args],
        env: resolveNamedEnv(server.env, server.envNames, platform, input.warn),
      });
    } else {
      const headers: Record<string, string> = {};
      if (server.authEnvName !== undefined) {
        const token = platform[server.authEnvName];
        if (token === undefined) {
          input.warn?.(
            { names: [server.authEnvName], mcpServer: server.name },
            "MCP 服务的认证环境变量在平台的环境里找不到，跳过了",
          );
        } else if (token !== "") {
          headers.Authorization = `Bearer ${token}`;
        }
      }
      out.push({
        name: server.name,
        transport: server.transport,
        url: server.url,
        headers,
      });
    }
  }
  return out;
}

/** 合并工作目录本地技能与统一网关工程生效技能：同名（大小写不敏感）工作区本地条目优先（2026-12-11 T-0127 设计 §1.5）。 */
export function mergeOpenhandsSkills(
  workspaceSkills: readonly DiscoveredSkill[],
  gatewaySkills: readonly DiscoveredSkill[],
): DiscoveredSkill[] {
  if (gatewaySkills.length === 0) return [...workspaceSkills];
  const seen = new Set(workspaceSkills.map((item) => item.name.toLowerCase()));
  const out = [...workspaceSkills];
  for (const item of gatewaySkills) {
    const key = item.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** 合并助手显式静态 MCP 与统一网关工程生效 MCP：同名（大小写不敏感）助手显式条目优先（2026-12-11 T-0127 设计 §1.5）。 */
export function mergeOpenhandsMcpConfig(
  assistantMcp: readonly ResolvedMcpEntry[],
  gatewayMcp: readonly ResolvedMcpEntry[],
): ResolvedMcpEntry[] {
  if (gatewayMcp.length === 0) return [...assistantMcp];
  const seen = new Set(assistantMcp.map((item) => item.name.toLowerCase()));
  const out = [...assistantMcp];
  for (const item of gatewayMcp) {
    const key = item.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
