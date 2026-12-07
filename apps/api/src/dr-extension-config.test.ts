import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultDrStagingRoot } from "./config-dr-extension.ts";
import { loadConfig } from "./config.ts";

/**
 * 异地容灾与外部存活监控定制扩展环境变量白名单与全有全无校验单测（规格 DR-06、DR-07）。
 */

const SENTINEL_ID = "AKID-SENTINEL-NEVER-ECHO-1234";
const SENTINEL_KEY = "SKEY-SENTINEL-NEVER-ECHO-9876";
const SENTINEL_TOKEN = "STOK-SENTINEL-NEVER-ECHO-5555";

const VALID_COS = {
  DR_COS_SECRET_ID: SENTINEL_ID,
  DR_COS_SECRET_KEY: SENTINEL_KEY,
  DR_COS_BUCKET: "dr-prod-bucket-1250000000",
  DR_COS_REGION: "ap-shanghai",
} as const;

const VALID_KUMA = {
  UPTIME_KUMA_BASE_URL: "http://127.0.0.1:3001/",
  UPTIME_KUMA_SLUG: "prod_status-1",
} as const;

describe("定制扩展环境变量配置（规格 DR-06、DR-07）", () => {
  it("空环境通过，双项均为 undefined，零报错", () => {
    const cfg = loadConfig({});
    expect(cfg.drExtension).toEqual({ enabled: true, dr: undefined, uptime: undefined });
    expect(defaultDrStagingRoot("/srv/nexus")).toBe(join("/srv/nexus", "dr-staging"));
  });

  it("全配 COS 与 Uptime-Kuma 时正确解析缺省值与显式覆盖值", () => {
    const cfg = loadConfig({
      DATA_DIR: "/srv/nexus-data",
      ...VALID_COS,
      DR_COS_SECURITY_TOKEN: SENTINEL_TOKEN,
      DR_COS_PREFIX: "prod/cluster-a",
      DR_COS_ENDPOINT: "https://cos.example.test/",
      DR_COS_STORAGE_CLASS: "STANDARD_IA",
      DR_COS_KEEP_COPIES: "14",
      DR_COS_STALE_HOURS: "72",
      DR_COS_TIMEOUT_SECONDS: "90",
      DR_COS_PART_SIZE_MIB: "10",
      DR_COS_MULTIPART_THRESHOLD_MIB: "20",
      DR_COS_BYPASS_PROXY: "false",
      ...VALID_KUMA,
      UPTIME_KUMA_TIMEOUT_MS: "4500",
      UPTIME_KUMA_CACHE_TTL_SECONDS: "15",
      UPTIME_KUMA_STALE_TTL_SECONDS: "120",
      UPTIME_KUMA_BYPASS_PROXY: "0",
    });

    expect(cfg.drExtension.dr).toEqual({
      secretId: SENTINEL_ID,
      secretKey: SENTINEL_KEY,
      securityToken: SENTINEL_TOKEN,
      bucket: "dr-prod-bucket-1250000000",
      region: "ap-shanghai",
      prefix: "prod/cluster-a",
      endpoint: "https://cos.example.test",
      storageClass: "STANDARD_IA",
      keepCopies: 14,
      staleThresholdHours: 72,
      timeoutMs: 90_000,
      partSizeBytes: 10 * 1024 * 1024,
      multipartThresholdBytes: 20 * 1024 * 1024,
      bypassProxy: false,
      stagingRoot: join("/srv/nexus-data", "dr-staging"),
    });
    expect(cfg.drExtension.uptime).toEqual({
      baseUrl: "http://127.0.0.1:3001",
      slug: "prod_status-1",
      timeoutMs: 4500,
      cacheTtlMs: 15_000,
      staleTtlMs: 120_000,
      bypassProxy: false,
    });
  });

  it("DR_EXTENSION_ENABLED=false 总开关熔断：即使提供 COS/Kuma 变量仍双双禁用", () => {
    const cfg = loadConfig({
      DR_EXTENSION_ENABLED: "false",
      ...VALID_COS,
      ...VALID_KUMA,
    });
    expect(cfg.drExtension).toEqual({ enabled: false, dr: undefined, uptime: undefined });
  });

  it("COS 四必填项逐一缺项即在启动期抛错，仅点名变量名且严禁回显哨兵密钥", () => {
    const keys = Object.keys(VALID_COS) as Array<keyof typeof VALID_COS>;
    for (const omitted of keys) {
      const env: Record<string, string> = { ...VALID_COS };
      delete env[omitted];
      let caught: Error | undefined;
      try {
        loadConfig(env);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught, `缺失 ${omitted}`).toBeInstanceOf(Error);
      expect(caught?.message).toContain(omitted);
      expect(caught?.message).not.toContain(SENTINEL_ID);
      expect(caught?.message).not.toContain(SENTINEL_KEY);
    }

    // 仅传一个空白串的密钥视作未设
    expect(() => loadConfig({ ...VALID_COS, DR_COS_SECRET_KEY: "   " })).toThrow(
      /DR_COS_SECRET_KEY/,
    );
  });

  it("Uptime-Kuma 两必填项同存同缺", () => {
    expect(() => loadConfig({ UPTIME_KUMA_BASE_URL: VALID_KUMA.UPTIME_KUMA_BASE_URL })).toThrow(
      /UPTIME_KUMA_SLUG/,
    );
    expect(() => loadConfig({ UPTIME_KUMA_SLUG: VALID_KUMA.UPTIME_KUMA_SLUG })).toThrow(
      /UPTIME_KUMA_BASE_URL/,
    );
  });

  it("非法桶名、地域、前缀、生产非 HTTPS 端点、越界调参与空 DR_STAGING_ROOT 均启动即拒", () => {
    expect(() => loadConfig({ ...VALID_COS, DR_COS_BUCKET: "Bad_Bucket" })).toThrow(
      /DR_COS_BUCKET/,
    );
    expect(() => loadConfig({ ...VALID_COS, DR_COS_REGION: "AP_SHANGHAI" })).toThrow(
      /DR_COS_REGION/,
    );
    for (const badPrefix of ["", "/abs", "trail/", "a//b", "a/../b"]) {
      expect(() => loadConfig({ ...VALID_COS, DR_COS_PREFIX: badPrefix }), badPrefix).toThrow(
        /DR_COS_PREFIX/,
      );
    }
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        ...VALID_COS,
        DR_COS_ENDPOINT: "http://cos.example.test",
      }),
    ).toThrow(/DR_COS_ENDPOINT/);
    expect(() =>
      loadConfig({
        ...VALID_COS,
        DR_COS_ENDPOINT: "https://user:pass@cos.example.test",
      }),
    ).toThrow(/DR_COS_ENDPOINT/);
    expect(() =>
      loadConfig({
        ...VALID_COS,
        DR_COS_PART_SIZE_MIB: "16",
        DR_COS_MULTIPART_THRESHOLD_MIB: "8",
      }),
    ).toThrow(/DR_COS_MULTIPART_THRESHOLD_MIB/);
    expect(() => loadConfig({ DR_STAGING_ROOT: "" })).toThrow(/DR_STAGING_ROOT/);
    expect(() => loadConfig({ DR_COS_KEEP_COPIES: "0" })).toThrow(/DR_COS_KEEP_COPIES/);
    expect(() => loadConfig({ DR_COS_STALE_HOURS: "2161" })).toThrow(/DR_COS_STALE_HOURS/);
    expect(() => loadConfig({ DR_COS_TIMEOUT_SECONDS: "9" })).toThrow(/DR_COS_TIMEOUT_SECONDS/);
    expect(() =>
      loadConfig({
        ...VALID_KUMA,
        UPTIME_KUMA_SLUG: "bad/slug",
      }),
    ).toThrow(/UPTIME_KUMA_SLUG/);
    expect(() =>
      loadConfig({
        ...VALID_KUMA,
        UPTIME_KUMA_CACHE_TTL_SECONDS: "120",
        UPTIME_KUMA_STALE_TTL_SECONDS: "60",
      }),
    ).toThrow(/UPTIME_KUMA_STALE_TTL_SECONDS/);
    expect(() => loadConfig({ UPTIME_KUMA_TIMEOUT_MS: "100" })).toThrow(/UPTIME_KUMA_TIMEOUT_MS/);
  });
});
