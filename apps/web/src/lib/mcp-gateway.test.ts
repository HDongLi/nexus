import { describe, expect, it } from "vitest";
import {
  TOKEN_PLACEHOLDER,
  buildMcpServersJsonSnippet,
  effectiveSourceBadgeOf,
  explainMcpGatewayFailure,
  parseMcpGatewaySearch,
  parseSkillDraft,
  parseTokenIssueDraft,
  resolveTokenExpiresAt,
  splitEnvNamesList,
  splitLinesList,
  validateGatewaySlug,
} from "./mcp-gateway.ts";

describe("能力网关前端纯函数规则与错误映射（T-0128 / 设计 §7.1–§7.2）", () => {
  it("生成标准 mcpServers JSON 片段：签发态预填 nxgw_ 明文，关闭后回退占位符且无尾斜杠重复", () => {
    const prefilled = buildMcpServersJsonSnippet({
      origin: "http://127.0.0.1:4261/",
      projectSlug: "Alpha-Core",
      tokenSecret: "nxgw_secret_test_token_1234567890",
    });
    expect(JSON.parse(prefilled)).toEqual({
      mcpServers: {
        "nexus-alpha-core": {
          type: "http",
          url: "http://127.0.0.1:4261/api/v1/mcp-gateway/rpc",
          headers: {
            Authorization: "Bearer nxgw_secret_test_token_1234567890",
          },
        },
      },
    });

    const template = buildMcpServersJsonSnippet({
      origin: "https://gateway.example.internal",
      projectSlug: "alpha-core",
      tokenSecret: null,
    });
    expect(JSON.parse(template)).toEqual({
      mcpServers: {
        "nexus-alpha-core": {
          type: "http",
          url: "https://gateway.example.internal/api/v1/mcp-gateway/rpc",
          headers: {
            Authorization: `Bearer ${TOKEN_PLACEHOLDER}`,
          },
        },
      },
    });
  });

  it("短名与 Skill 草稿校验：规范化小写并严禁连续双下划线 '__'", () => {
    expect(validateGatewaySlug("  Review-Guide_1 ")).toEqual({
      ok: true,
      slug: "review-guide_1",
    });
    expect(validateGatewaySlug("bad__slug").ok).toBe(false);
    expect(validateGatewaySlug("-bad").ok).toBe(false);

    const valid = parseSkillDraft({
      slug: "Code-Style",
      title: " 编码规约 ",
      description: " 工程基线 ",
      contentMarkdown: "# 规约正文\n遵守单向依赖。",
      enabled: true,
    });
    expect(valid).toEqual({
      ok: true,
      value: {
        slug: "code-style",
        title: "编码规约",
        description: "工程基线",
        contentMarkdown: "# 规约正文\n遵守单向依赖。",
        enabled: true,
      },
    });
    expect(
      parseSkillDraft({
        slug: "code-style",
        title: "编码规约",
        description: "",
        contentMarkdown: "   ",
        enabled: true,
      }).ok,
    ).toBe(false);
  });

  it("令牌签发草稿与到期预设换算：支持 7d / 30d / 90d / never 并校验限频边界", () => {
    const baseMs = Date.UTC(2026, 11, 11, 0, 0, 0);
    expect(resolveTokenExpiresAt("never", baseMs)).toBeNull();
    expect(resolveTokenExpiresAt("7d", baseMs)).toBe("2026-12-18T00:00:00.000Z");
    expect(resolveTokenExpiresAt("30d", baseMs)).toBe("2027-01-10T00:00:00.000Z");
    expect(resolveTokenExpiresAt("90d", baseMs)).toBe("2027-03-11T00:00:00.000Z");

    const okDraft = parseTokenIssueDraft(
      { name: " 本地客户端 ", rateLimitInput: "60", expiryPreset: "30d" },
      baseMs,
    );
    expect(okDraft).toEqual({
      ok: true,
      value: {
        name: "本地客户端",
        rateLimitPerMinute: 60,
        expiresAt: "2027-01-10T00:00:00.000Z",
      },
    });
    expect(
      parseTokenIssueDraft({ name: "超限", rateLimitInput: "1001", expiryPreset: "never" }, baseMs)
        .ok,
    ).toBe(false);
  });

  it("URL 搜索参数、列表切分与生效能力来源徽标映射", () => {
    expect(parseMcpGatewaySearch({ project: "  proj-1  " })).toEqual({ project: "proj-1" });
    expect(parseMcpGatewaySearch({ project: "   " })).toEqual({});
    expect(splitLinesList(" --port \n 8080 \n\n")).toEqual(["--port", "8080"]);
    expect(splitEnvNamesList("API_TOKEN, LOG_LEVEL\nEXTRA_VAR")).toEqual([
      "API_TOKEN",
      "LOG_LEVEL",
      "EXTRA_VAR",
    ]);
    expect(effectiveSourceBadgeOf({ sourceScope: "global", overridesGlobal: false })).toEqual({
      tone: "ok",
      label: "全局可信",
    });
    expect(effectiveSourceBadgeOf({ sourceScope: "project", overridesGlobal: true })).toEqual({
      tone: "warn",
      label: "工程专属覆盖",
    });
    expect(effectiveSourceBadgeOf({ sourceScope: "project", overridesGlobal: false })).toEqual({
      tone: "neutral",
      label: "工程专属",
    });
  });

  it("错误解释：422 凭据拦截常显命中类型与请求号，400 SSRF 拦截与 409 冲突清晰可读", () => {
    const blocked = explainMcpGatewayFailure(
      {
        status: 422,
        code: "mcp_gateway_skill_credential_blocked",
        message: "安检拦截",
        requestId: "req-422-cred",
      },
      { hits: [{ type: "private-key-block", count: 1 }] },
    );
    expect(blocked.title).toContain("凭据安检拦截");
    expect(blocked.detail).toContain("private-key-block");
    expect(blocked.requestId).toBe("req-422-cred");

    const ssrf = explainMcpGatewayFailure({
      status: 400,
      code: "mcp_gateway_ssrf_blocked",
      message: "禁止访问云元数据地址 169.254.169.254",
      requestId: "req-400-ssrf",
    });
    expect(ssrf.title).toContain("SSRF");
    expect(ssrf.detail).toContain("169.254.169.254");
    expect(ssrf.requestId).toBe("req-400-ssrf");

    const taken = explainMcpGatewayFailure({
      status: 409,
      code: "mcp_gateway_slug_taken",
      message: "slug taken",
      requestId: "req-409",
    });
    expect(taken.title).toBe("短名已被占用");
  });
});
