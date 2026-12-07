import { describe, expect, it } from "vitest";
import {
  buildUpstreamHttpHeaders,
  buildUpstreamWsRequest,
  extractCookieValue,
  parsePreviewProxyTarget,
  rewriteLocationHeader,
  rewriteSetCookieHeader,
  sanitizeUpstreamResponseHeaders,
  stripSessionCookie,
} from "./proxy-headers.ts";
import { sanitizeUpstreamWsResponseHead } from "./ws-proxy.ts";

describe("路径解析与防穿越/SSRF（PR-12）", () => {
  it("正常解析裸前缀、根路径与带查询串的子路径", () => {
    expect(parsePreviewProxyTarget("http://127.0.0.1:4260/preview/my-app")).toEqual({
      kind: "ok",
      slug: "my-app",
      needsTrailingSlash: true,
      upstreamPath: "/",
      rawQuery: "",
    });
    expect(parsePreviewProxyTarget("/preview/my-app?a=1")).toEqual({
      kind: "ok",
      slug: "my-app",
      needsTrailingSlash: true,
      upstreamPath: "/?a=1",
      rawQuery: "?a=1",
    });
    expect(parsePreviewProxyTarget("/preview/my-app/hello/world?x=1&y=2")).toEqual({
      kind: "ok",
      slug: "my-app",
      needsTrailingSlash: false,
      upstreamPath: "/hello/world?x=1&y=2",
      rawQuery: "?x=1&y=2",
    });
  });

  it("非 /preview/<slug> 路径返回 not_found", () => {
    for (const url of ["/preview", "/preview/", "/api/v1/previews", "/other"]) {
      expect(parsePreviewProxyTarget(url), url).toEqual({ kind: "not_found" });
    }
  });

  it("拒绝路径穿越、编码穿越、协议相对前缀、NUL/CR/LF、反斜杠与非法 slug", () => {
    const bad = [
      "/preview/my-app/../secret",
      "/preview/my-app/a/../../secret",
      "/preview/my-app/%2e%2e/secret",
      "/preview/my-app/%2E%2E/secret",
      "/preview/my-app/%2f..%2fsecret",
      "/preview/my-app//evil.example/x",
      "/preview/my-app/foo%00bar",
      "/preview/my-app/foo\u0000bar",
      "/preview/my-app/foo%0d%0abar",
      "/preview/my-app/foo\\bar",
      "/preview/my-app/bad%ZZ",
      "/preview/BAD_SLUG/index.html",
      "/preview/-bad/index.html",
      "/preview/../etc/passwd",
    ];
    for (const url of bad) {
      expect(parsePreviewProxyTarget(url), url).toEqual({ kind: "invalid" });
    }
  });
});

describe("Cookie 剥离、身份头覆写与出站头改写（PR-13）", () => {
  it("精准提取并彻底剥离 SESSION_COOKIE，保留应用自有 Cookie", () => {
    const raw = "theme=dark; nexus_session=secret-token-1; lang=zh; nexus_session=dup";
    expect(extractCookieValue(raw, "nexus_session")).toBe("secret-token-1");
    expect(stripSessionCookie(raw, "nexus_session")).toBe("theme=dark; lang=zh");
    expect(stripSessionCookie("nexus_session=only", "nexus_session")).toBeUndefined();
    expect(stripSessionCookie(undefined, "nexus_session")).toBeUndefined();
  });

  it("入站 HTTP 与 WS 头剥离会话 Cookie、忽略伪造身份头并强制覆写真实身份", () => {
    const incoming = new Headers({
      host: "nexus.example.test",
      cookie: "nexus_session=secret; app_sid=keep",
      "x-nexus-user": "spoofed",
      "x-nexus-role": "admin",
      "x-nexus-preview": "0",
      "x-forwarded-prefix": "/evil",
      connection: "keep-alive, x-custom-hop",
      "x-custom-hop": "drop-me",
      accept: "application/json",
    });
    const out = buildUpstreamHttpHeaders({
      headers: incoming,
      slug: "demo",
      port: 19123,
      sessionCookieName: "nexus_session",
      user: { username: "alice", isAdmin: false },
      protocol: "https",
      originalHost: "nexus.example.test",
      requestId: "req-1",
    });
    expect(out.cookie).toBe("app_sid=keep");
    expect(out.host).toBe("127.0.0.1:19123");
    expect(out["x-nexus-user"]).toBe("alice");
    expect(out["x-nexus-role"]).toBe("user");
    expect(out["x-nexus-preview"]).toBe("1");
    expect(out["x-forwarded-prefix"]).toBe("/preview/demo");
    expect(out["x-forwarded-proto"]).toBe("https");
    expect(out["x-forwarded-host"]).toBe("nexus.example.test");
    expect(out["x-request-id"]).toBe("req-1");
    expect(out["x-custom-hop"]).toBeUndefined();
    expect(out.connection).toBeUndefined();

    const wsReq = buildUpstreamWsRequest({
      rawHeaders: [
        "Host",
        "nexus.example.test",
        "Upgrade",
        "websocket",
        "Connection",
        "Upgrade",
        "Sec-WebSocket-Key",
        "dGhlIHNhbXBsZSBub25jZQ==",
        "Cookie",
        "nexus_session=secret; ws_app=1",
        "X-Nexus-User",
        "fake-admin",
      ],
      upstreamPath: "/ws?room=1",
      slug: "demo",
      port: 19123,
      sessionCookieName: "nexus_session",
      user: { username: "chief", isAdmin: true },
      protocol: "http",
      originalHost: "127.0.0.1:4261",
    });
    expect(wsReq).toContain("GET /ws?room=1 HTTP/1.1\r\n");
    expect(wsReq).toContain("Cookie: ws_app=1\r\n");
    expect(wsReq).not.toContain("nexus_session");
    expect(wsReq).not.toContain("fake-admin");
    expect(wsReq).toContain("Host: 127.0.0.1:19123\r\n");
    expect(wsReq).toContain("X-Nexus-User: chief\r\n");
    expect(wsReq).toContain("X-Nexus-Role: admin\r\n");
    expect(wsReq).toContain("X-Forwarded-Prefix: /preview/demo\r\n");
  });

  it("出站 Set-Cookie 丢弃平台会话 Cookie，其余改写 Path 且剥离 Domain", () => {
    expect(
      rewriteSetCookieHeader("nexus_session=evil; Path=/; HttpOnly", "demo", "nexus_session"),
    ).toBeUndefined();
    expect(
      rewriteSetCookieHeader(
        "app_pref=dark; Path=/; Domain=evil.test; HttpOnly",
        "demo",
        "nexus_session",
      ),
    ).toBe("app_pref=dark; Path=/preview/demo/; HttpOnly");
    expect(rewriteSetCookieHeader("no_path=1; SameSite=Lax", "demo", "nexus_session")).toBe(
      "no_path=1; SameSite=Lax; Path=/preview/demo/",
    );
    expect(
      rewriteSetCookieHeader("scoped=1; Path=/preview/demo/sub", "demo", "nexus_session"),
    ).toBe("scoped=1; Path=/preview/demo/sub");
  });

  it("出站 Location 改写相对根路径与本机回环地址，不泄露回环端口", () => {
    expect(rewriteLocationHeader("/next?a=1", "demo", 19123)).toBe("/preview/demo/next?a=1");
    expect(rewriteLocationHeader("/preview/demo/already", "demo", 19123)).toBe(
      "/preview/demo/already",
    );
    expect(rewriteLocationHeader("http://127.0.0.1:19123/dash?k=v", "demo", 19123)).toBe(
      "/preview/demo/dash?k=v",
    );
    expect(rewriteLocationHeader("http://127.0.0.1:19123", "demo", 19123)).toBe("/preview/demo/");
    expect(rewriteLocationHeader("https://external.example/docs", "demo", 19123)).toBe(
      "https://external.example/docs",
    );
    expect(rewriteLocationHeader("//external.example/x", "demo", 19123)).toBe(
      "//external.example/x",
    );
  });

  it("出站总消毒附加三项安全响应头并剥离 hop-by-hop", () => {
    const out = sanitizeUpstreamResponseHeaders(
      {
        "content-type": "text/html",
        connection: "keep-alive",
        "transfer-encoding": "chunked",
        location: "/home",
        "set-cookie": ["nexus_session=hijack; Path=/", "pref=1; Path=/"],
      },
      "demo",
      19123,
      "nexus_session",
    );
    expect(out.get("content-type")).toBe("text/html");
    expect(out.get("connection")).toBeNull();
    expect(out.get("transfer-encoding")).toBeNull();
    expect(out.get("location")).toBe("/preview/demo/home");
    expect(out.getSetCookie()).toEqual(["pref=1; Path=/preview/demo/"]);
    expect(out.get("x-content-type-options")).toBe("nosniff");
    expect(out.get("referrer-policy")).toBe("no-referrer");
    expect(out.get("x-frame-options")).toBe("SAMEORIGIN");
  });

  it("WebSocket 升级响应头消毒：101/302 均剔除会话 Cookie、改写 Path 与 Location，畸形头判失败", () => {
    const ok101 = sanitizeUpstreamWsResponseHead(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Accept: abc",
        "Set-Cookie: nexus_session=hijack; Path=/; HttpOnly",
        "Set-Cookie: pref=1; Path=/; Domain=evil.test",
        "Set-Cookie: sub=2; Path=/preview/demo/sub",
      ].join("\r\n"),
      "demo",
      19123,
      "nexus_session",
    );
    expect(ok101.ok).toBe(true);
    if (ok101.ok) {
      expect(ok101.statusCode).toBe(101);
      expect(ok101.head).not.toContain("nexus_session");
      expect(ok101.head).toContain("Set-Cookie: pref=1; Path=/preview/demo/\r\n");
      expect(ok101.head).toContain("Set-Cookie: sub=2; Path=/preview/demo/sub\r\n");
      expect(ok101.head.endsWith("\r\n\r\n")).toBe(true);
    }

    const ok302 = sanitizeUpstreamWsResponseHead(
      [
        "HTTP/1.1 302 Found",
        "Location: http://127.0.0.1:19123/login",
        "Set-Cookie: nexus_session=hijack; Path=/",
        "Set-Cookie: sid=1; Path=/",
        "Connection: keep-alive",
      ].join("\r\n"),
      "demo",
      19123,
      "nexus_session",
    );
    expect(ok302.ok).toBe(true);
    if (ok302.ok) {
      expect(ok302.statusCode).toBe(302);
      expect(ok302.head).toContain("Location: /preview/demo/login\r\n");
      expect(ok302.head).not.toContain("127.0.0.1");
      expect(ok302.head).not.toContain("nexus_session");
      expect(ok302.head).toContain("Set-Cookie: sid=1; Path=/preview/demo/\r\n");
      expect(ok302.head).toContain("Connection: close\r\n");
    }

    for (const bad of [
      "NOT_HTTP 101",
      "HTTP/1.1 101 Switching Protocols\r\nMalformedHeaderWithoutColon",
      "HTTP/1.1 101 Switching Protocols\r\nBad Name: 1",
      "HTTP/1.1 101 Switching Protocols\r\nX-Test: a\u0000b",
    ]) {
      expect(sanitizeUpstreamWsResponseHead(bad, "demo", 19123, "nexus_session")).toEqual({
        ok: false,
      });
    }
  });
});
