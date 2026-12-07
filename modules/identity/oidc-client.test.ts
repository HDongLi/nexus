import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  createOidcHttpClient,
  OIDC_DISCOVERY_TTL_MS,
  OIDC_USER_AGENT,
  resolveEndpointsFromDiscovery,
  rewriteViaRelay,
  type OidcRawRequest,
  type OidcRuntimeConfig,
  type OidcTransport,
} from "./oidc-client.ts";
import { createClock } from "./testing/fake.ts";

const BASE_CONFIG: OidcRuntimeConfig = {
  issuer: "https://idp.example.test",
  clientId: "nexus-client",
  clientSecret: "super-secret-value-never-leak",
  providerName: "企业账号",
  scopes: "openid profile",
  redirectUri: "https://nexus.example.test/signin-oidc",
  autoClaimNonAdmin: false,
};

describe("OIDC 端点解析与中继分离（PA-12、PA-16、PA-20）", () => {
  it("无中继时走发现文档端点，发现缺项自动回落 OpenIddict 标准路径", () => {
    expect(resolveEndpointsFromDiscovery(BASE_CONFIG, undefined)).toEqual({
      authorizationEndpoint: "https://idp.example.test/connect/authorize",
      tokenEndpoint: "https://idp.example.test/connect/token",
      userinfoEndpoint: "https://idp.example.test/connect/userinfo",
      endSessionEndpoint: "https://idp.example.test/connect/logout",
    });

    expect(
      resolveEndpointsFromDiscovery(BASE_CONFIG, {
        authorization_endpoint: "https://idp.example.test/oauth2/auth",
        token_endpoint: "https://idp.example.test/oauth2/token",
        userinfo_endpoint: "https://idp.example.test/oauth2/userinfo",
        end_session_endpoint: "https://idp.example.test/oauth2/logout",
      }),
    ).toEqual({
      authorizationEndpoint: "https://idp.example.test/oauth2/auth",
      tokenEndpoint: "https://idp.example.test/oauth2/token",
      userinfoEndpoint: "https://idp.example.test/oauth2/userinfo",
      endSessionEndpoint: "https://idp.example.test/oauth2/logout",
    });
  });

  it("配置 OIDC_RELAY_BASE 时仅重写 token 与 userinfo，浏览器 authorize/logout 恒留真 issuer", () => {
    const withRelay: OidcRuntimeConfig = {
      ...BASE_CONFIG,
      issuer: "https://idp.example.test/auth",
      relayBase: "http://127.0.0.1:9443/relay",
    };
    const endpoints = resolveEndpointsFromDiscovery(withRelay, {
      authorization_endpoint: "https://idp.example.test/auth/oauth2/authorize",
      token_endpoint: "https://idp.example.test/auth/oauth2/token",
      userinfo_endpoint: "https://idp.example.test/auth/oauth2/userinfo",
      end_session_endpoint: "https://idp.example.test/auth/oauth2/logout",
    });
    expect(endpoints.authorizationEndpoint).toBe("https://idp.example.test/auth/oauth2/authorize");
    expect(endpoints.endSessionEndpoint).toBe("https://idp.example.test/auth/oauth2/logout");
    expect(endpoints.tokenEndpoint).toBe("http://127.0.0.1:9443/relay/oauth2/token");
    expect(endpoints.userinfoEndpoint).toBe("http://127.0.0.1:9443/relay/oauth2/userinfo");

    // 即使经中继拉回的发现文档误把 authorize/logout 写成了中继地址，也强制还原为真 issuer
    const rewrittenBack = resolveEndpointsFromDiscovery(withRelay, {
      authorization_endpoint: "http://127.0.0.1:9443/relay/connect/authorize",
      end_session_endpoint: "http://127.0.0.1:9443/relay/connect/logout",
    });
    expect(rewrittenBack.authorizationEndpoint).toBe(
      "https://idp.example.test/auth/connect/authorize",
    );
    expect(rewrittenBack.endSessionEndpoint).toBe("https://idp.example.test/auth/connect/logout");

    expect(
      rewriteViaRelay(
        "https://other.example.test/v1/token",
        "https://idp.example.test",
        "http://127.0.0.1:9443",
      ),
    ).toBe("http://127.0.0.1:9443/v1/token");
  });

  it("显式配置端点在发现失败时优先于默认路径", () => {
    const withExplicit: OidcRuntimeConfig = {
      ...BASE_CONFIG,
      endpoints: {
        authorizationEndpoint: "https://idp.example.test/custom/auth",
        tokenEndpoint: "https://idp.example.test/custom/token",
      },
    };
    const endpoints = resolveEndpointsFromDiscovery(withExplicit, undefined);
    expect(endpoints.authorizationEndpoint).toBe("https://idp.example.test/custom/auth");
    expect(endpoints.tokenEndpoint).toBe("https://idp.example.test/custom/token");
    expect(endpoints.userinfoEndpoint).toBe("https://idp.example.test/connect/userinfo");
    expect(endpoints.endSessionEndpoint).toBe("https://idp.example.test/connect/logout");
  });
});

describe("发现缓存 1 小时、WAF User-Agent 与错误脱敏（PA-16、PA-23）", () => {
  it("发现文档命中缓存 1 小时，超时后重新探测；探测失败回落默认端点且带浏览器 UA", async () => {
    const clock = createClock();
    const seen: OidcRawRequest[] = [];
    let failNext = false;
    const transport: OidcTransport = async (req) => {
      seen.push(req);
      if (failNext) throw new Error("network down");
      return {
        status: 200,
        json: {
          authorization_endpoint: "https://idp.example.test/oidc/auth",
          token_endpoint: "https://idp.example.test/oidc/token",
          userinfo_endpoint: "https://idp.example.test/oidc/me",
          end_session_endpoint: "https://idp.example.test/oidc/bye",
        },
      };
    };
    const client = createOidcHttpClient({ transport, now: clock.now });

    const first = await client.resolveEndpoints(BASE_CONFIG);
    expect(first.authorizationEndpoint).toBe("https://idp.example.test/oidc/auth");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers["user-agent"]).toBe(OIDC_USER_AGENT);

    // 59 分钟内命中缓存，不重复探测
    clock.tick(OIDC_DISCOVERY_TTL_MS - 1000);
    await client.resolveEndpoints(BASE_CONFIG);
    expect(seen).toHaveLength(1);

    // 超过 1 小时重新探测，本次模拟探测失败并验证自动回落默认路径
    clock.tick(2000);
    failNext = true;
    const fallback = await client.resolveEndpoints(BASE_CONFIG);
    expect(seen).toHaveLength(2);
    expect(fallback.authorizationEndpoint).toBe("https://idp.example.test/connect/authorize");
  });

  it("换票与 userinfo 请求携带浏览器 UA，失败报错绝不含 clientSecret/codeVerifier/accessToken", async () => {
    const seen: OidcRawRequest[] = [];
    const transport: OidcTransport = async (req) => {
      seen.push(req);
      if (req.url.endsWith("/token")) {
        return { status: 400, json: { error: "invalid_grant" } };
      }
      return { status: 401, json: { error: "invalid_token" } };
    };
    const client = createOidcHttpClient({ transport });
    const verifier = "verifier-secret-must-not-appear";
    const token = "access-token-must-not-appear";

    await expect(
      client.exchangeCode({
        config: BASE_CONFIG,
        tokenEndpoint: "https://idp.example.test/token",
        code: "code-1",
        codeVerifier: verifier,
      }),
    ).rejects.toThrow(/HTTP 400 \(invalid_grant\)/);
    try {
      await client.exchangeCode({
        config: BASE_CONFIG,
        tokenEndpoint: "https://idp.example.test/token",
        code: "code-1",
        codeVerifier: verifier,
      });
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain(BASE_CONFIG.clientSecret);
      expect(msg).not.toContain(verifier);
    }

    try {
      await client.fetchUserInfo({
        config: BASE_CONFIG,
        userinfoEndpoint: "https://idp.example.test/userinfo",
        accessToken: token,
      });
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain("HTTP 401");
      expect(msg).not.toContain(token);
    }

    expect(seen.every((req) => req.headers["user-agent"] === OIDC_USER_AGENT)).toBe(true);
  });

  it("默认直连传输绕过系统代理环境变量，成功直连本地回环测试服务", async () => {
    const receivedUa: string[] = [];
    const server = http.createServer((req, res) => {
      receivedUa.push(req.headers["user-agent"] ?? "");
      if (req.url === "/.well-known/openid-configuration") {
        const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            userinfo_endpoint: `${base}/userinfo`,
            end_session_endpoint: `${base}/logout`,
          }),
        );
        return;
      }
      if (req.url === "/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "loopback-at" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sub: "sub-loopback", preferred_username: "loopback" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const prevProxy = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = "http://127.0.0.1:1";
    try {
      const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const client = createOidcHttpClient();
      const cfg: OidcRuntimeConfig = { ...BASE_CONFIG, issuer: base };
      const endpoints = await client.resolveEndpoints(cfg);
      const token = await client.exchangeCode({
        config: cfg,
        tokenEndpoint: endpoints.tokenEndpoint,
        code: "c1",
        codeVerifier: "v1",
      });
      const info = await client.fetchUserInfo({
        config: cfg,
        userinfoEndpoint: endpoints.userinfoEndpoint,
        accessToken: token.accessToken,
      });
      expect(info).toEqual({ sub: "sub-loopback", preferredUsername: "loopback", name: undefined });
      expect(receivedUa).toEqual([OIDC_USER_AGENT, OIDC_USER_AGENT, OIDC_USER_AGENT]);
    } finally {
      if (prevProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevProxy;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
