import type { CosStorageClass } from "@nexus/dr-extension";
import { join } from "node:path";
import { z } from "zod";

/**
 * 异地容灾与外部存活监控定制扩展环境变量白名单与全有全无校验（规格 DR-06、DR-07；设计 P6 §2.4、§3.1）。
 * 2026-12-07 独立成文件以守住 apps/api/src/config.ts ≤ 400 行（铁律 8）；报错只点名环境变量名，绝不回显任何密钥值。
 */

const boundedIntEnv = (min: number, max: number, fallback: number) =>
  z.preprocess(
    (value) =>
      value === undefined
        ? fallback
        : typeof value === "string" && value.trim() === ""
          ? Number.NaN
          : value,
    z.coerce.number().int().min(min).max(max),
  );

const booleanEnv = (fallback: boolean) =>
  z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((value) => (value === undefined ? fallback : value === "true" || value === "1"));

const optionalTrimmed = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value === "" ? undefined : value));

/** 高敏凭据：不 trim 有效值，全空白视作未设，仅驻留内存。 */
const optionalSecret = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.trim() === "" ? undefined : value));

export const drExtensionEnvFields = {
  DR_EXTENSION_ENABLED: z.enum(["auto", "false"]).default("auto"),
  DR_COS_SECRET_ID: optionalSecret,
  DR_COS_SECRET_KEY: optionalSecret,
  DR_COS_BUCKET: optionalTrimmed,
  DR_COS_REGION: optionalTrimmed,
  DR_COS_PREFIX: z.string().trim().default("nexus-dr"),
  DR_COS_ENDPOINT: optionalTrimmed,
  DR_COS_SECURITY_TOKEN: optionalSecret,
  DR_COS_STORAGE_CLASS: z.enum(["STANDARD", "STANDARD_IA", "ARCHIVE"]).default("STANDARD"),
  DR_COS_KEEP_COPIES: boundedIntEnv(1, 90, 7),
  DR_COS_STALE_HOURS: boundedIntEnv(1, 2160, 168),
  DR_COS_TIMEOUT_SECONDS: boundedIntEnv(10, 600, 120),
  DR_COS_PART_SIZE_MIB: boundedIntEnv(5, 64, 8),
  DR_COS_MULTIPART_THRESHOLD_MIB: boundedIntEnv(5, 128, 16),
  DR_COS_BYPASS_PROXY: booleanEnv(true),
  DR_STAGING_ROOT: z.string().min(1).optional(),
  UPTIME_KUMA_BASE_URL: optionalTrimmed,
  UPTIME_KUMA_SLUG: optionalTrimmed,
  UPTIME_KUMA_TIMEOUT_MS: boundedIntEnv(500, 15_000, 3_000),
  UPTIME_KUMA_CACHE_TTL_SECONDS: boundedIntEnv(5, 300, 30),
  UPTIME_KUMA_STALE_TTL_SECONDS: boundedIntEnv(30, 3_600, 300),
  UPTIME_KUMA_BYPASS_PROXY: booleanEnv(true),
};

const envObject = z.object(drExtensionEnvFields);
export type DrExtensionEnvValues = z.output<typeof envObject>;

export interface DrCosRuntimeConfig {
  secretId: string;
  secretKey: string;
  securityToken?: string | undefined;
  bucket: string;
  region: string;
  prefix: string;
  endpoint?: string | undefined;
  storageClass: CosStorageClass;
  keepCopies: number;
  staleThresholdHours: number;
  timeoutMs: number;
  partSizeBytes: number;
  multipartThresholdBytes: number;
  bypassProxy: boolean;
  stagingRoot: string;
}

export interface DrUptimeRuntimeConfig {
  baseUrl: string;
  slug: string;
  timeoutMs: number;
  cacheTtlMs: number;
  staleTtlMs: number;
  bypassProxy: boolean;
}

export interface DrExtensionRuntimeConfig {
  enabled: boolean;
  dr: DrCosRuntimeConfig | undefined;
  uptime: DrUptimeRuntimeConfig | undefined;
}

const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9/_-]{0,127}$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function defaultDrStagingRoot(dataDir: string): string {
  return join(dataDir, "dr-staging");
}

function failEnv(name: string, message: string): never {
  throw new Error(`环境变量不合法：\n${name}: ${message}`);
}

function parseHttpBaseUrl(name: string, raw: string, requireHttps: boolean): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    failEnv(name, "不是合法的地址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    failEnv(name, "协议只能是 http 或 https");
  }
  if (requireHttps && url.protocol !== "https:") {
    failEnv(name, "生产环境（NODE_ENV=production）必须使用 https 端点");
  }
  if (url.username !== "" || url.password !== "") {
    failEnv(name, "不能带账号和口令");
  }
  if (url.search !== "" || url.hash !== "") {
    failEnv(name, "不能带查询串或片段");
  }
  return url.href.replace(/\/+$/, "");
}

function validatePrefix(prefix: string): string {
  if (
    !PREFIX_RE.test(prefix) ||
    prefix.startsWith("/") ||
    prefix.endsWith("/") ||
    prefix.includes("//") ||
    prefix.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    failEnv("DR_COS_PREFIX", "必须为相对安全前缀，不含首尾斜杠、连续斜杠或 ..");
  }
  return prefix;
}

export function resolveDrExtensionConfig(
  data: DrExtensionEnvValues,
  nodeEnv: "development" | "test" | "production",
  dataDir: string,
): DrExtensionRuntimeConfig {
  if (data.DR_EXTENSION_ENABLED === "false") {
    return { enabled: false, dr: undefined, uptime: undefined };
  }

  const prefix = validatePrefix(data.DR_COS_PREFIX);
  if (data.DR_COS_MULTIPART_THRESHOLD_MIB < data.DR_COS_PART_SIZE_MIB) {
    failEnv("DR_COS_MULTIPART_THRESHOLD_MIB", "不能小于 DR_COS_PART_SIZE_MIB");
  }
  const endpoint =
    data.DR_COS_ENDPOINT === undefined
      ? undefined
      : parseHttpBaseUrl("DR_COS_ENDPOINT", data.DR_COS_ENDPOINT, nodeEnv === "production");

  const drCore: Array<[string, string | undefined]> = [
    ["DR_COS_SECRET_ID", data.DR_COS_SECRET_ID],
    ["DR_COS_SECRET_KEY", data.DR_COS_SECRET_KEY],
    ["DR_COS_BUCKET", data.DR_COS_BUCKET],
    ["DR_COS_REGION", data.DR_COS_REGION],
  ];
  const drPresent = drCore.filter(([, value]) => value !== undefined).length;
  if (drPresent > 0 && drPresent < drCore.length) {
    const missing = drCore.filter(([, value]) => value === undefined).map(([name]) => name);
    failEnv(
      missing.join(", "),
      "腾讯云 COS 容灾配置不完整，必须同时提供 DR_COS_SECRET_ID、DR_COS_SECRET_KEY、DR_COS_BUCKET 与 DR_COS_REGION",
    );
  }

  let dr: DrCosRuntimeConfig | undefined;
  if (drPresent === drCore.length) {
    const bucket = data.DR_COS_BUCKET!;
    const region = data.DR_COS_REGION!;
    if (!BUCKET_RE.test(bucket)) {
      failEnv("DR_COS_BUCKET", "桶名格式不合法，只允许小写字母、数字和连字符");
    }
    if (!REGION_RE.test(region)) {
      failEnv("DR_COS_REGION", "地域码格式不合法，只允许小写字母、数字和连字符");
    }
    dr = {
      secretId: data.DR_COS_SECRET_ID!,
      secretKey: data.DR_COS_SECRET_KEY!,
      ...(data.DR_COS_SECURITY_TOKEN === undefined
        ? {}
        : { securityToken: data.DR_COS_SECURITY_TOKEN }),
      bucket,
      region,
      prefix,
      ...(endpoint === undefined ? {} : { endpoint }),
      storageClass: data.DR_COS_STORAGE_CLASS,
      keepCopies: data.DR_COS_KEEP_COPIES,
      staleThresholdHours: data.DR_COS_STALE_HOURS,
      timeoutMs: data.DR_COS_TIMEOUT_SECONDS * 1_000,
      partSizeBytes: data.DR_COS_PART_SIZE_MIB * 1024 * 1024,
      multipartThresholdBytes: data.DR_COS_MULTIPART_THRESHOLD_MIB * 1024 * 1024,
      bypassProxy: data.DR_COS_BYPASS_PROXY,
      stagingRoot: data.DR_STAGING_ROOT ?? defaultDrStagingRoot(dataDir),
    };
  }

  if (data.UPTIME_KUMA_STALE_TTL_SECONDS < data.UPTIME_KUMA_CACHE_TTL_SECONDS) {
    failEnv("UPTIME_KUMA_STALE_TTL_SECONDS", "不能小于 UPTIME_KUMA_CACHE_TTL_SECONDS");
  }

  const uptimeCore: Array<[string, string | undefined]> = [
    ["UPTIME_KUMA_BASE_URL", data.UPTIME_KUMA_BASE_URL],
    ["UPTIME_KUMA_SLUG", data.UPTIME_KUMA_SLUG],
  ];
  const uptimePresent = uptimeCore.filter(([, value]) => value !== undefined).length;
  if (uptimePresent > 0 && uptimePresent < uptimeCore.length) {
    const missing = uptimeCore.filter(([, value]) => value === undefined).map(([name]) => name);
    failEnv(
      missing.join(", "),
      "Uptime-Kuma 配置不完整，必须同时提供 UPTIME_KUMA_BASE_URL 与 UPTIME_KUMA_SLUG",
    );
  }

  let uptime: DrUptimeRuntimeConfig | undefined;
  if (uptimePresent === uptimeCore.length) {
    const baseUrl = parseHttpBaseUrl("UPTIME_KUMA_BASE_URL", data.UPTIME_KUMA_BASE_URL!, false);
    const slug = data.UPTIME_KUMA_SLUG!;
    if (!SLUG_RE.test(slug)) {
      failEnv("UPTIME_KUMA_SLUG", "状态页标识只允许字母、数字、下划线和连字符（1..64 位）");
    }
    uptime = {
      baseUrl,
      slug,
      timeoutMs: data.UPTIME_KUMA_TIMEOUT_MS,
      cacheTtlMs: data.UPTIME_KUMA_CACHE_TTL_SECONDS * 1_000,
      staleTtlMs: data.UPTIME_KUMA_STALE_TTL_SECONDS * 1_000,
      bypassProxy: data.UPTIME_KUMA_BYPASS_PROXY,
    };
  }

  return { enabled: true, dr, uptime };
}
