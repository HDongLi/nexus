import { describe, expect, it } from "vitest";
import { builtinCredentialInspection, type McpGatewayInspection } from "./credential-rules.ts";
import {
  formatNamespacedToolName,
  inspectSkillFields,
  mergeEffectiveServers,
  mergeEffectiveSkills,
  normalizeSlug,
  parseNamespacedToolName,
  validateAuthHeaderName,
  validateStdioConfig,
  ZERO_PROJECT_ID,
} from "./rules.ts";

describe("modules/mcp-gateway rules 纯函数规则测试", () => {
  it("normalizeSlug：强制小写、合法标识符通过、严禁包含双下划线 '__'", () => {
    expect(normalizeSlug("  Code-Review_1 ")).toEqual({ ok: true, slug: "code-review_1" });
    expect(normalizeSlug("a")).toEqual({ ok: true, slug: "a" });

    expect(normalizeSlug("bad__slug").ok).toBe(false);
    expect(normalizeSlug("prefix__middle__end").ok).toBe(false);
    expect(normalizeSlug("-leading-dash").ok).toBe(false);
    expect(normalizeSlug("_leading_under").ok).toBe(false);
    expect(normalizeSlug("has space").ok).toBe(false);
    expect(normalizeSlug("a".repeat(41)).ok).toBe(false);
  });

  it("<serverSlug>__<toolName> 命名空间往返单射：即使上游工具名本身含 '__' 亦无歧义还原", () => {
    const encoded = formatNamespacedToolName("repo-tools", "git__diff__head");
    expect(encoded).toBe("repo-tools__git__diff__head");
    expect(parseNamespacedToolName(encoded)).toEqual({
      serverSlug: "repo-tools",
      rawToolName: "git__diff__head",
    });

    expect(parseNamespacedToolName("no_namespace_here")).toBeUndefined();
    expect(parseNamespacedToolName("__missing_server")).toBeUndefined();
    expect(parseNamespacedToolName("server__")).toBeUndefined();
    expect(parseNamespacedToolName("INVALID_UPPER__tool")).toBeUndefined();
  });

  it("validateAuthHeaderName：缺省回退 Authorization，阻断逐跳与路由敏感请求头", () => {
    expect(validateAuthHeaderName(undefined, true)).toEqual({
      ok: true,
      headerName: "Authorization",
    });
    expect(validateAuthHeaderName("", false)).toEqual({ ok: true, headerName: "" });
    expect(validateAuthHeaderName("X-Custom-Token", true)).toEqual({
      ok: true,
      headerName: "X-Custom-Token",
    });

    for (const forbidden of [
      "Host",
      "Cookie",
      "Origin",
      "Content-Length",
      "Transfer-Encoding",
      "X-Forwarded-For",
      "X-Nexus-Project-Id",
    ]) {
      expect(validateAuthHeaderName(forbidden, true).ok, forbidden).toBe(false);
    }
    expect(validateAuthHeaderName("Bad Header", true).ok).toBe(false);
  });

  it("validateStdioConfig：校验命令与参数控制字符/硬编码凭据，并拦截 NEXUS_ 保留环境变量名", () => {
    const ok = validateStdioConfig({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
      envNames: ["MCP_FS_ROOT", "API_ENDPOINT"],
    });
    expect(ok).toEqual({
      ok: true,
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
      envNames: ["API_ENDPOINT", "MCP_FS_ROOT"],
    });

    expect(validateStdioConfig({ command: "node\nmalicious.js" }).ok).toBe(false);
    expect(
      validateStdioConfig({
        command: "node",
        args: ["--token=sk-ant-api03-FAKE00000000000000000000"],
      }).ok,
    ).toBe(false);
    expect(
      validateStdioConfig({
        command: "node",
        envNames: ["NEXUS_MCP_GATEWAY_SECRET_KEY"],
      }).ok,
    ).toBe(false);
    expect(
      validateStdioConfig({
        command: "node",
        envNames: ["lowercase_var"],
      }).ok,
    ).toBe(false);
  });

  it("inspectSkillFields：拦截模拟密钥块与厂商令牌（含主检查件恒放行时的内置规则兜底），放行正常文档", () => {
    const clean = inspectSkillFields(
      {
        title: "认证排障规约",
        description: "检查 password 字段长度校验规则",
        contentMarkdown: "# 规约\n不要在源码中硬编码任何密钥或令牌。",
      },
      builtinCredentialInspection,
      ZERO_PROJECT_ID,
    );
    expect(clean).toEqual({ blocked: false, hits: [] });

    const pemBody = [
      `-----${"BEGIN"} ${"PRIVATE"} ${"KEY"}-----`,
      "FAKE_FIXTURE_KEY_MATERIAL_0123456789ABCDEF",
      `-----${"END"} ${"PRIVATE"} ${"KEY"}-----`,
    ].join("\n");
    const passthroughStub: McpGatewayInspection = (text) => ({
      text,
      hits: [],
      verdict: "passed",
    });
    const caughtByFallback = inspectSkillFields(
      { title: "坏规约", description: "", contentMarkdown: pemBody },
      passthroughStub,
      ZERO_PROJECT_ID,
    );
    expect(caughtByFallback.blocked).toBe(true);
    expect(caughtByFallback.hits).toEqual([{ type: "private-key-block", count: 1 }]);
  });

  it("mergeEffectiveSkills & mergeEffectiveServers：过滤停用项、同 slug 工程专属覆盖全局、按字典序稳定输出", () => {
    const skills = mergeEffectiveSkills(
      [
        {
          id: "g-1",
          slug: "review",
          title: "全局代码审查",
          description: "",
          contentMarkdown: "global review",
          enabled: true,
        },
        {
          id: "g-2",
          slug: "alpha",
          title: "全局 Alpha",
          description: "",
          contentMarkdown: "global alpha",
          enabled: true,
        },
        {
          id: "g-3",
          slug: "disabled-global",
          title: "已停用",
          description: "",
          contentMarkdown: "off",
          enabled: false,
        },
      ],
      [
        {
          id: "p-1",
          slug: "Review",
          title: "工程定制审查",
          description: "",
          contentMarkdown: "project review",
          enabled: true,
        },
        {
          id: "p-2",
          slug: "zeta",
          title: "工程 Zeta",
          description: "",
          contentMarkdown: "project zeta",
          enabled: true,
        },
      ],
    );
    expect(
      skills.map((s) => [s.slug, s.sourceScope, s.overridesGlobal, s.contentMarkdown]),
    ).toEqual([
      ["alpha", "global", false, "global alpha"],
      ["review", "project", true, "project review"],
      ["zeta", "project", false, "project zeta"],
    ]);

    const servers = mergeEffectiveServers(
      [
        {
          id: "gs-1",
          slug: "docs",
          title: "全局文档源",
          description: "",
          transport: "http",
          url: "https://docs.example.org/mcp",
          authHeaderName: "",
          secretCipher: "",
          secretMask: "",
          command: "",
          args: [],
          envNames: [],
          enabled: true,
        },
      ],
      [
        {
          id: "ps-1",
          slug: "docs",
          title: "工程专属文档源",
          description: "",
          transport: "http",
          url: "https://proj-docs.example.org/mcp",
          authHeaderName: "Authorization",
          secretCipher: "v1:a:b:c",
          secretMask: "••••1234",
          command: "",
          args: [],
          envNames: [],
          enabled: true,
        },
      ],
    );
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({
      slug: "docs",
      sourceScope: "project",
      overridesGlobal: true,
      url: "https://proj-docs.example.org/mcp",
    });
  });
});
