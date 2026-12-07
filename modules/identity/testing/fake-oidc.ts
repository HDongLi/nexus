import {
  resolveEndpointsFromDiscovery,
  type DiscoveryDocument,
  type OidcEndpoints,
  type OidcHttpClient,
  type OidcRuntimeConfig,
  type OidcTokenResult,
  type OidcUserInfo,
} from "../oidc-client.ts";

/**
 * 单元测试与集成测试用内存 OIDC 客户端桩（设计 P1「模块边界」，2026-12-06）。
 * 可编排发现成功/失败、换票结果、userinfo 字段、异常与调用计数，绝不发真实外网请求。
 * 不依赖任何 devDependency，经 modules/identity/index.ts 转出口供 apps/api 集成测试使用。
 */

export interface FakeOidcCallLog {
  resolveCalls: OidcRuntimeConfig[];
  exchangeCalls: Array<{ tokenEndpoint: string; code: string; codeVerifier: string }>;
  userinfoCalls: Array<{ userinfoEndpoint: string; accessToken: string }>;
}

export interface FakeOidcHandlers {
  /** 发现文档：返回文档对象，返回 undefined 走默认回落，或抛错。 */
  discovery?: DiscoveryDocument | undefined;
  /** 换票行为：可按 code 返回不同 accessToken 或抛错。 */
  exchange?: (input: {
    config: OidcRuntimeConfig;
    tokenEndpoint: string;
    code: string;
    codeVerifier: string;
  }) => Promise<OidcTokenResult> | OidcTokenResult;
  /** userinfo 行为：可按 accessToken 返回不同身份或抛错。 */
  userinfo?: (input: {
    config: OidcRuntimeConfig;
    userinfoEndpoint: string;
    accessToken: string;
  }) => Promise<OidcUserInfo> | OidcUserInfo;
}

export interface FakeOidcClient {
  client: OidcHttpClient;
  calls: FakeOidcCallLog;
  handlers: FakeOidcHandlers;
}

export function createFakeOidcClient(initial: FakeOidcHandlers = {}): FakeOidcClient {
  const handlers: FakeOidcHandlers = { ...initial };
  const calls: FakeOidcCallLog = {
    resolveCalls: [],
    exchangeCalls: [],
    userinfoCalls: [],
  };

  const client: OidcHttpClient = {
    async resolveEndpoints(config): Promise<OidcEndpoints> {
      calls.resolveCalls.push(config);
      return resolveEndpointsFromDiscovery(config, handlers.discovery);
    },
    async exchangeCode(input): Promise<OidcTokenResult> {
      calls.exchangeCalls.push({
        tokenEndpoint: input.tokenEndpoint,
        code: input.code,
        codeVerifier: input.codeVerifier,
      });
      if (handlers.exchange !== undefined) {
        return handlers.exchange(input);
      }
      return { accessToken: `fake-at-${input.code}` };
    },
    async fetchUserInfo(input): Promise<OidcUserInfo> {
      calls.userinfoCalls.push({
        userinfoEndpoint: input.userinfoEndpoint,
        accessToken: input.accessToken,
      });
      if (handlers.userinfo !== undefined) {
        return handlers.userinfo(input);
      }
      return { sub: "fake-sub-1", preferredUsername: "sso-user", name: "SSO 用户" };
    },
  };

  return { client, calls, handlers };
}
