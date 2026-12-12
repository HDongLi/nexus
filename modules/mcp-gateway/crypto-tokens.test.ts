import { describe, expect, it } from "vitest";
import {
  decryptUpstreamSecret,
  deriveGatewayCipherKey,
  encryptUpstreamSecret,
  formatUpstreamAuthHeader,
  maskSecretValue,
} from "./crypto.ts";
import {
  constantTimeHashEquals,
  extractGatewayBearerToken,
  hashMcpGatewayToken,
  issueMcpGatewayToken,
  MCP_GATEWAY_TOKEN_DISPLAY_PREFIX_LENGTH,
  MCP_GATEWAY_TOKEN_PREFIX,
  secondsUntilNextUtcMinute,
  utcMinuteOf,
} from "./tokens.ts";

describe("modules/mcp-gateway AES-256-GCM 代持密钥与 nxgw_ 令牌测试", () => {
  it("AES-256-GCM：随机 IV 每次产出不同密文、零明文残留、防篡改与跨密钥隔离", () => {
    const keyA = deriveGatewayCipherKey("unit-test-gateway-master-key-alpha");
    const keyB = deriveGatewayCipherKey("unit-test-gateway-master-key-beta");
    const rawSecret = "upstream-secret-value-99887766";

    const c1 = encryptUpstreamSecret(rawSecret, keyA);
    const c2 = encryptUpstreamSecret(rawSecret, keyA);
    expect(c1.startsWith("v1:")).toBe(true);
    expect(c2.startsWith("v1:")).toBe(true);
    expect(c1).not.toBe(c2);
    expect(c1).not.toContain(rawSecret);

    expect(decryptUpstreamSecret(c1, keyA)).toBe(rawSecret);
    expect(decryptUpstreamSecret(c2, keyA)).toBe(rawSecret);

    // 换错密钥或篡改 authTag 均拒绝解密
    expect(() => decryptUpstreamSecret(c1, keyB)).toThrow();
    const parts = c1.split(":");
    const flipped = `${parts[0]}:${parts[1]}:${"A".repeat(22)}:${parts[3]}`;
    expect(() => decryptUpstreamSecret(flipped, keyA)).toThrow();
  });

  it("maskSecretValue 与 formatUpstreamAuthHeader：掩码零明文前缀泄露，Authorization 自动补 Bearer", () => {
    expect(maskSecretValue("")).toBe("");
    expect(maskSecretValue("short123")).toBe("••••••");
    expect(maskSecretValue("0123456789abcd")).toBe("••••abcd");

    expect(formatUpstreamAuthHeader("", "tok_xyz")).toEqual({
      headerName: "Authorization",
      headerValue: "Bearer tok_xyz",
    });
    expect(formatUpstreamAuthHeader("authorization", "Bearer already_prefixed")).toEqual({
      headerName: "authorization",
      headerValue: "Bearer already_prefixed",
    });
    expect(formatUpstreamAuthHeader("X-API-Key", "raw_custom_key")).toEqual({
      headerName: "X-API-Key",
      headerValue: "raw_custom_key",
    });
  });

  it("nxgw_ 令牌签发、Bearer 提取、恒时 SHA-256 比对与 UTC 分钟窗口计算", () => {
    const issued = issueMcpGatewayToken();
    expect(issued.token.startsWith(MCP_GATEWAY_TOKEN_PREFIX)).toBe(true);
    expect(issued.token).toHaveLength(48);
    expect(issued.tokenPrefix).toHaveLength(MCP_GATEWAY_TOKEN_DISPLAY_PREFIX_LENGTH);
    expect(issued.tokenPrefix).toBe(issued.token.slice(0, 12));
    expect(issued.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.tokenHash).toBe(hashMcpGatewayToken(issued.token));

    expect(extractGatewayBearerToken(`Bearer ${issued.token}`)).toBe(issued.token);
    expect(extractGatewayBearerToken(`bearer ${issued.token}`)).toBe(issued.token);
    expect(extractGatewayBearerToken("Bearer nx_task_not_a_gateway_token")).toBeUndefined();
    expect(extractGatewayBearerToken("Bearer nxgw_")).toBeUndefined();
    expect(extractGatewayBearerToken("Bearer nxgw_含非ASCII字符")).toBeUndefined();
    expect(extractGatewayBearerToken(`Basic ${issued.token}`)).toBeUndefined();
    expect(extractGatewayBearerToken(undefined)).toBeUndefined();

    const other = issueMcpGatewayToken();
    expect(constantTimeHashEquals(issued.tokenHash, issued.tokenHash)).toBe(true);
    expect(constantTimeHashEquals(issued.tokenHash, other.tokenHash)).toBe(false);
    expect(constantTimeHashEquals("not-a-hex-hash", issued.tokenHash)).toBe(false);

    const sampleTime = new Date("2026-12-11T13:45:18.000Z");
    expect(utcMinuteOf(sampleTime)).toBe("2026-12-11T13:45");
    expect(secondsUntilNextUtcMinute(sampleTime)).toBe(42);
  });
});
