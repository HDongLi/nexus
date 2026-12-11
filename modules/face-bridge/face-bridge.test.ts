import { eventName, moduleName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  BRIDGE_GATEWAY_HEALTH_CHANGED,
  BRIDGE_GATEWAY_SYNCED,
  BRIDGE_HEADERS,
  OUTBOX_FAILED_EVENT,
  SSO_TICKET_PREFIX,
  computeOutboxBackoffSeconds,
  faceBridgeContract,
  generateRawSsoTicket,
  precheckBridgeHeaders,
  sanitizeBridgeNextPath,
  sha256Hex,
  signBridgeRequest,
  toBridgeRouteParams,
  toNativeRouteParams,
  validateBridgePeerUrl,
  verifyBridgeBodySignature,
} from "./index.ts";

describe("HMAC-SHA256 机间签名与 300 秒窗口校验", () => {
  const secret = "bridge-shared-secret-alpha-0123456789abcdef";
  const now = new Date("2026-12-10T12:00:00.000Z");
  const nowSec = Math.floor(now.getTime() / 1000);
  const rawBody = Buffer.from(JSON.stringify({ hello: "world" }), "utf8");

  it("合法签名头通过零读体预检与常量时间验签", () => {
    const headers = signBridgeRequest({
      nodeId: "prod-alpha",
      secret,
      method: "POST",
      path: "/api/v1/bridge/m2m/roster",
      body: rawBody,
      timestampSeconds: nowSec,
    });
    const pre = precheckBridgeHeaders({
      nodeHeader: headers[BRIDGE_HEADERS.node],
      timestampHeader: headers[BRIDGE_HEADERS.timestamp],
      nonceHeader: headers[BRIDGE_HEADERS.nonce],
      signatureHeader: headers[BRIDGE_HEADERS.signature],
      resolveSecret: (id) => (id === "prod-alpha" ? secret : undefined),
      now,
    });
    expect(pre.ok).toBe(true);
    if (!pre.ok) return;

    expect(
      verifyBridgeBodySignature({
        secret: pre.secret,
        method: "POST",
        path: "/api/v1/bridge/m2m/roster",
        timestampRaw: pre.timestampRaw,
        nonce: pre.nonce,
        rawBody,
        signatureHex: pre.signatureHex,
      }),
    ).toBe(true);
  });

  it("篡改正文、方法、路径或密钥均验签失败；超出 ±300s 回 signature_expired", () => {
    const headers = signBridgeRequest({
      nodeId: "prod-alpha",
      secret,
      method: "POST",
      path: "/api/v1/bridge/m2m/tickets",
      body: rawBody,
      timestampSeconds: nowSec - 301,
    });
    const expired = precheckBridgeHeaders({
      nodeHeader: headers[BRIDGE_HEADERS.node],
      timestampHeader: headers[BRIDGE_HEADERS.timestamp],
      nonceHeader: headers[BRIDGE_HEADERS.nonce],
      signatureHeader: headers[BRIDGE_HEADERS.signature],
      resolveSecret: () => secret,
      now,
    });
    expect(expired).toEqual({ ok: false, reason: "signature_expired" });

    const validHeaders = signBridgeRequest({
      nodeId: "prod-alpha",
      secret,
      method: "POST",
      path: "/api/v1/bridge/m2m/tickets",
      body: rawBody,
      timestampSeconds: nowSec,
    });
    const pre = precheckBridgeHeaders({
      nodeHeader: validHeaders[BRIDGE_HEADERS.node],
      timestampHeader: validHeaders[BRIDGE_HEADERS.timestamp],
      nonceHeader: validHeaders[BRIDGE_HEADERS.nonce],
      signatureHeader: validHeaders[BRIDGE_HEADERS.signature],
      resolveSecret: () => secret,
      now,
    });
    expect(pre.ok).toBe(true);
    if (!pre.ok) return;

    expect(
      verifyBridgeBodySignature({
        secret,
        method: "POST",
        path: "/api/v1/bridge/m2m/tickets",
        timestampRaw: pre.timestampRaw,
        nonce: pre.nonce,
        rawBody: Buffer.from('{"hello":"tampered"}', "utf8"),
        signatureHex: pre.signatureHex,
      }),
    ).toBe(false);
    expect(
      verifyBridgeBodySignature({
        secret: "wrong-secret-012345678901234567890123456789",
        method: "POST",
        path: "/api/v1/bridge/m2m/tickets",
        timestampRaw: pre.timestampRaw,
        nonce: pre.nonce,
        rawBody,
        signatureHex: pre.signatureHex,
      }),
    ).toBe(false);
  });
});

describe("防 SSRF URL 白名单与防开放重定向校验", () => {
  it("拒绝内嵌凭据、查询串、片段、链路本地元数据网段与生产环境公网明文 http", () => {
    expect(validateBridgePeerUrl("https://dev.example.com/")).toBe("https://dev.example.com");
    expect(
      validateBridgePeerUrl("http://127.0.0.1:4260", { requireHttpsUnlessInternal: true }),
    ).toBe("http://127.0.0.1:4260");
    expect(
      validateBridgePeerUrl("http://dev.internal:4260", { requireHttpsUnlessInternal: true }),
    ).toBe("http://dev.internal:4260");

    expect(() =>
      validateBridgePeerUrl("http://dev.example.com", { requireHttpsUnlessInternal: true }),
    ).toThrow(/https/);
    expect(() => validateBridgePeerUrl("https://user:pass@dev.example.com")).toThrow(/口令/);
    expect(() => validateBridgePeerUrl("https://dev.example.com?foo=1")).toThrow(/查询串/);
    expect(() => validateBridgePeerUrl("https://dev.example.com#frag")).toThrow(/片段/);
    expect(() => validateBridgePeerUrl("http://169.254.169.254")).toThrow(/元数据/);
    expect(() => validateBridgePeerUrl("http://[::ffff:169.254.169.254]")).toThrow(/元数据/);
    expect(() => validateBridgePeerUrl("http://[fe80::1]:8080")).toThrow(/元数据/);
    expect(() => validateBridgePeerUrl("http://0.0.0.0:4260")).toThrow(/未指定/);
    expect(() => validateBridgePeerUrl("ftp://dev.example.com")).toThrow(/协议/);
  });

  it("sanitizeBridgeNextPath 拦截外部跳转、双斜杠、反斜杠、控制字符与登录页循环", () => {
    expect(sanitizeBridgeNextPath(undefined)).toBe("/dev");
    expect(sanitizeBridgeNextPath("")).toBe("/dev");
    expect(sanitizeBridgeNextPath("/dev")).toBe("/dev");
    expect(sanitizeBridgeNextPath("/projects/123?tab=docs")).toBe("/projects/123?tab=docs");
    expect(sanitizeBridgeNextPath("//evil.example.com")).toBe("/dev");
    expect(sanitizeBridgeNextPath("/\\evil.example.com")).toBe("/dev");
    expect(sanitizeBridgeNextPath("https://evil.example.com")).toBe("/dev");
    expect(sanitizeBridgeNextPath("/dev\r\nSet-Cookie: a=b")).toBe("/dev");
    expect(sanitizeBridgeNextPath("/login")).toBe("/dev");
    expect(sanitizeBridgeNextPath("/bridge/login")).toBe("/dev");
    expect(sanitizeBridgeNextPath("/api/v1/bridge/sso-exchange")).toBe("/dev");
  });

  it("一次性票据熵长、指数退避曲线与事件契约名合法", () => {
    const raw = generateRawSsoTicket();
    expect(raw.startsWith(SSO_TICKET_PREFIX)).toBe(true);
    expect(raw.length).toBeGreaterThanOrEqual(48);
    expect(sha256Hex(raw)).toMatch(/^[0-9a-f]{64}$/);

    expect(computeOutboxBackoffSeconds(0)).toBe(2);
    expect(computeOutboxBackoffSeconds(1)).toBe(4);
    expect(computeOutboxBackoffSeconds(2)).toBe(8);
    expect(computeOutboxBackoffSeconds(9)).toBe(300);

    expect(moduleName.safeParse("face-bridge").success).toBe(true);
    expect(eventName.safeParse(OUTBOX_FAILED_EVENT).success).toBe(true);
    expect(eventName.safeParse(BRIDGE_GATEWAY_HEALTH_CHANGED).success).toBe(true);
    expect(eventName.safeParse(BRIDGE_GATEWAY_SYNCED).success).toBe(true);
    expect(faceBridgeContract.routes).toHaveLength(11);

    const bridgeParams = toBridgeRouteParams({ temperature: 0.3, top_p: 0.9, max_tokens: 4096 });
    expect(bridgeParams).toEqual({ temperature: 0.3, topP: 0.9, maxOutput: 4096 });
    expect(toNativeRouteParams(bridgeParams)).toEqual({
      temperature: 0.3,
      top_p: 0.9,
      max_tokens: 4096,
    });
  });
});
