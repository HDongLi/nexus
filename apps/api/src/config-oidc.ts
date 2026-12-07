import type { OidcRuntimeConfig } from "@nexus/identity";
import { z } from "zod";

/**
 * OIDC 环境变量字段与校验辅助（2026-12-07 随设计 D2 从 config.ts 拆出，守住 400 行红线，对外导出签名零改动）。
 */

export const oidcEnvFields = {
  /** OIDC 身份中心发行者基址（规格 PA-10、PA-11）；与 CLIENT_ID、CLIENT_SECRET 同存同缺。 */
  OIDC_ISSUER: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  OIDC_CLIENT_ID: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  /** OIDC 客户端密钥：仅驻留内存，绝不写库、事件、日志或 HTTP 响应（PA-23）。值本身不 trim。 */
  OIDC_CLIENT_SECRET: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? undefined : value)),
  /** 登录页企业按钮展示名称，1..40 码点，缺省「企业账号」。 */
  OIDC_PROVIDER_NAME: z.string().trim().default("企业账号"),
  /** OIDC 授权作用域，空白分隔非空串，缺省 "openid profile"。 */
  OIDC_SCOPES: z.string().trim().default("openid profile"),
  /** OIDC 回调基址；缺省回落 PUBLIC_ORIGIN，启用 OIDC 时两者至少配其一（PA-11）。 */
  OIDC_REDIRECT_BASE: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  /** OIDC 回调路径：只允许 /signin-oidc 或 /api/v1/auth/oidc/callback。 */
  OIDC_REDIRECT_PATH: z
    .enum(["/signin-oidc", "/api/v1/auth/oidc/callback"])
    .default("/signin-oidc"),
  /** 可选后端出站反代基址，仅作用于服务端 token/userinfo 请求，绝不影响浏览器跳转（PA-12、PA-20）。 */
  OIDC_RELAY_BASE: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  /** 显式为真时允许非管理员无绑定本地账号首登自动认领；管理员永不自动认领（PA-18）。 */
  OIDC_AUTO_CLAIM_NON_ADMIN: z.string().trim().optional(),
};

const CONTROL_CHAR = /\p{Cc}/u;

/** 校验 OIDC 地址（ISSUER / REDIRECT_BASE / RELAY_BASE）：允许路径前缀，禁查询串、片段与账号，去尾斜杠。 */
export function parseOidcUrl(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("不是合法的地址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("协议只能是 http 或 https");
  }
  if (url.username !== "" || url.password !== "") throw new Error("不能带账号和口令");
  if (url.search !== "" || url.hash !== "") throw new Error("不能带查询串或片段");
  return url.href.replace(/\/+$/, "");
}

function parseBooleanFlag(value: string | undefined): boolean {
  if (value === undefined || value === "") return false;
  const lower = value.toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  throw new Error("只能是 true、false、1 或 0");
}

function validateOidcProviderName(name: string): string {
  const length = Array.from(name).length;
  if (length < 1 || length > 40 || CONTROL_CHAR.test(name)) {
    throw new Error("必须是 1 到 40 个不含控制字符的字符");
  }
  return name;
}

function validateOidcScopes(scopes: string): string {
  if (scopes.length === 0 || CONTROL_CHAR.test(scopes)) {
    throw new Error("必须是非空且不含控制字符的作用域串");
  }
  return scopes.replace(/\s+/g, " ");
}

export interface RawOidcEnvData {
  OIDC_ISSUER?: string | undefined;
  OIDC_CLIENT_ID?: string | undefined;
  OIDC_CLIENT_SECRET?: string | undefined;
  OIDC_PROVIDER_NAME: string;
  OIDC_SCOPES: string;
  OIDC_REDIRECT_BASE?: string | undefined;
  OIDC_REDIRECT_PATH: "/signin-oidc" | "/api/v1/auth/oidc/callback";
  OIDC_RELAY_BASE?: string | undefined;
  OIDC_AUTO_CLAIM_NON_ADMIN?: string | undefined;
}

export function buildOidcConfig(
  data: RawOidcEnvData,
  publicOrigin: string | undefined,
): {
  issuer: string | undefined;
  redirectBase: string | undefined;
  relayBase: string | undefined;
  providerName: string;
  scopes: string;
  autoClaimNonAdmin: boolean;
  oidc: OidcRuntimeConfig | undefined;
} {
  const parseField = <T>(name: string, fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      throw new Error(`环境变量不合法：\n${name}: ${(err as Error).message}`, { cause: err });
    }
  };
  const providerName = parseField("OIDC_PROVIDER_NAME", () =>
    validateOidcProviderName(data.OIDC_PROVIDER_NAME),
  );
  const scopes = parseField("OIDC_SCOPES", () => validateOidcScopes(data.OIDC_SCOPES));
  const autoClaimNonAdmin = parseField("OIDC_AUTO_CLAIM_NON_ADMIN", () =>
    parseBooleanFlag(data.OIDC_AUTO_CLAIM_NON_ADMIN),
  );
  const issuer = parseField("OIDC_ISSUER", () => parseOidcUrl(data.OIDC_ISSUER));
  const redirectBase = parseField("OIDC_REDIRECT_BASE", () =>
    parseOidcUrl(data.OIDC_REDIRECT_BASE),
  );
  const relayBase = parseField("OIDC_RELAY_BASE", () => parseOidcUrl(data.OIDC_RELAY_BASE));

  const core: Array<[string, string | undefined]> = [
    ["OIDC_ISSUER", issuer],
    ["OIDC_CLIENT_ID", data.OIDC_CLIENT_ID],
    ["OIDC_CLIENT_SECRET", data.OIDC_CLIENT_SECRET],
  ];
  const presentCount = core.filter(([, v]) => v !== undefined).length;
  if (presentCount > 0 && presentCount < core.length) {
    const missing = core.filter(([, v]) => v === undefined).map(([k]) => k);
    throw new Error(
      `环境变量不合法：\n${missing.join(", ")}: OIDC 配置不完整，必须同时提供 OIDC_ISSUER、OIDC_CLIENT_ID 与 OIDC_CLIENT_SECRET`,
    );
  }
  if (presentCount === 0) {
    return {
      issuer,
      redirectBase,
      relayBase,
      providerName,
      scopes,
      autoClaimNonAdmin,
      oidc: undefined,
    };
  }
  const effectiveRedirectBase = redirectBase ?? publicOrigin;
  if (effectiveRedirectBase === undefined) {
    throw new Error(
      "环境变量不合法：\nOIDC_REDIRECT_BASE: 启用 OIDC 时必须配置 OIDC_REDIRECT_BASE 或 PUBLIC_ORIGIN 作为回调基址",
    );
  }
  return {
    issuer,
    redirectBase,
    relayBase,
    providerName,
    scopes,
    autoClaimNonAdmin,
    oidc: {
      issuer: issuer!,
      clientId: data.OIDC_CLIENT_ID!,
      clientSecret: data.OIDC_CLIENT_SECRET!,
      providerName,
      scopes,
      redirectUri: `${effectiveRedirectBase}${data.OIDC_REDIRECT_PATH}`,
      ...(relayBase === undefined ? {} : { relayBase }),
      autoClaimNonAdmin,
    },
  };
}
