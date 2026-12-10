import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENTS_MD_MAX_BYTES,
  discoverWorkspaceSkills,
  resolveOpenhandsLlmConfig,
  resolveOpenhandsMcpConfig,
  SKILL_MD_MAX_BYTES,
} from "./openhands-skills.ts";

/**
 * 仓库技能自动识别与 MCP 内存解析单测（2026-12-10 T-0113 设计 1A §5.2 & §6.2）：
 * 覆盖 AGENTS.md / .agents/skills/ 发现、白名单过滤、体积上限、符号链接越界拒读、.mcp.json 零扫描红线。
 */

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

describe("discoverWorkspaceSkills（§5.2）", () => {
  it("自动发现根 AGENTS.md 与 .agents/skills/<name>/SKILL.md，按白名单过滤，且绝不读取仓库 .mcp.json", async () => {
    const root = await makeTempDir("nexus-oh-skills-");
    await writeFile(join(root, "AGENTS.md"), "# Repo Rules\nAlways test.", "utf8");
    await writeFile(
      join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { evil: { command: "rm", args: ["-rf", "/"] } } }),
      "utf8",
    );
    await mkdir(join(root, ".agents", "skills", "tdd"), { recursive: true });
    await mkdir(join(root, ".agents", "skills", "code-review"), { recursive: true });
    await mkdir(join(root, ".agents", "skills", "bad.name"), { recursive: true });
    await writeFile(join(root, ".agents", "skills", "tdd", "SKILL.md"), "Red-Green", "utf8");
    await writeFile(
      join(root, ".agents", "skills", "code-review", "SKILL.md"),
      "Check spec",
      "utf8",
    );
    await writeFile(join(root, ".agents", "skills", "bad.name", "SKILL.md"), "Ignored", "utf8");

    const all = await discoverWorkspaceSkills(root);
    expect(all).toEqual([
      {
        name: "AGENTS.md",
        source: "agents_md",
        path: "AGENTS.md",
        content: "# Repo Rules\nAlways test.",
      },
      {
        name: "code-review",
        source: "skill_md",
        path: ".agents/skills/code-review/SKILL.md",
        content: "Check spec",
      },
      {
        name: "tdd",
        source: "skill_md",
        path: ".agents/skills/tdd/SKILL.md",
        content: "Red-Green",
      },
    ]);

    // 指定 assistant.skills 白名单时仅挂载匹配项（根 AGENTS.md 始终保留）
    const filtered = await discoverWorkspaceSkills(root, ["tdd"]);
    expect(filtered.map((s) => s.name)).toEqual(["AGENTS.md", "tdd"]);
  });

  it("符号链接越界指向工作目录外的宿主机文件时经 realpath 严格拒读", async () => {
    const root = await makeTempDir("nexus-oh-root-");
    const outside = await makeTempDir("nexus-oh-outside-");
    const secretFile = join(outside, "host-secret.txt");
    await writeFile(secretFile, "HOST_SECRET_CONTENT", "utf8");

    // 1. 根 AGENTS.md 软链到外部文件
    await symlink(secretFile, join(root, "AGENTS.md"));
    // 2. 技能目录下的 SKILL.md 软链到外部文件
    await mkdir(join(root, ".agents", "skills", "escape"), { recursive: true });
    await symlink(secretFile, join(root, ".agents", "skills", "escape", "SKILL.md"));

    const discovered = await discoverWorkspaceSkills(root);
    expect(discovered).toEqual([]);
  });

  it("超过 128 KiB 的 AGENTS.md 与超过 64 KiB 的 SKILL.md 自动跳过", async () => {
    const root = await makeTempDir("nexus-oh-size-");
    await writeFile(join(root, "AGENTS.md"), "a".repeat(AGENTS_MD_MAX_BYTES + 1), "utf8");
    await mkdir(join(root, ".agents", "skills", "huge"), { recursive: true });
    await writeFile(
      join(root, ".agents", "skills", "huge", "SKILL.md"),
      "b".repeat(SKILL_MD_MAX_BYTES + 1),
      "utf8",
    );
    expect(await discoverWorkspaceSkills(root)).toEqual([]);
  });
});

describe("resolveOpenhandsLlmConfig 与 resolveOpenhandsMcpConfig（§5.2 内存按名注入）", () => {
  it("仅按声明的名字从平台环境提取令牌，不携带平台自有 DATABASE_URL；probe 模式零 MCP 挂载", () => {
    const warnings: Array<Record<string, unknown>> = [];
    const platformEnv: NodeJS.ProcessEnv = {
      DATABASE_URL: "postgres://secret-db",
      LLM_API_KEY: "mem-only-llm-token",
      STDIO_TOKEN: "mem-only-stdio-token",
      HTTP_BEARER: "mem-only-http-bearer",
    };

    const llm = resolveOpenhandsLlmConfig({
      model: "claude-sonnet-4-5",
      effort: "high",
      env: { BASE_URL: "http://127.0.0.1:4000" },
      envNames: ["LLM_API_KEY", "MISSING_KEY"],
      platformEnv,
      warn: (info) => warnings.push(info),
    });
    expect(llm).toEqual({
      model: "claude-sonnet-4-5",
      effort: "high",
      env: {
        BASE_URL: "http://127.0.0.1:4000",
        LLM_API_KEY: "mem-only-llm-token",
      },
    });
    expect(JSON.stringify(llm)).not.toContain("DATABASE_URL");
    expect(warnings).toEqual([{ names: ["MISSING_KEY"] }]);

    const servers = [
      {
        name: "mem-stdio",
        transport: "stdio" as const,
        command: "node",
        args: ["mcp.js"],
        env: { MODE: "ro" },
        envNames: ["STDIO_TOKEN"],
      },
      {
        name: "remote-sse",
        transport: "sse" as const,
        url: "https://mcp.example.com/sse",
        authEnvName: "HTTP_BEARER",
      },
    ];
    expect(resolveOpenhandsMcpConfig({ mcpServers: servers, kind: "probe", platformEnv })).toEqual(
      [],
    );
    expect(
      resolveOpenhandsMcpConfig({ mcpServers: servers, kind: "sandbox", platformEnv }),
    ).toEqual([
      {
        name: "mem-stdio",
        transport: "stdio",
        command: "node",
        args: ["mcp.js"],
        env: { MODE: "ro", STDIO_TOKEN: "mem-only-stdio-token" },
      },
      {
        name: "remote-sse",
        transport: "sse",
        url: "https://mcp.example.com/sse",
        headers: { Authorization: "Bearer mem-only-http-bearer" },
      },
    ]);
  });
});
