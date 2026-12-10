import type { OpenhandsRuntimeConfig } from "@nexus/sessions";
import { z } from "zod";

/**
 * 常驻 OpenHands Agent Server 运行时环境变量校验与换算（2026-12-10 T-0113 设计 1A §1.1）：
 * 沿用 config-preview-relay.ts 先例独立成卷，守住 config.ts ≤ 400 行（铁律 8）。
 * - NEXUS_OPENHANDS_SERVER_URL 强制本机回环（127.0.0.1 / ::1 / [::1] / localhost），禁账密、查询串与片段；
 * - NEXUS_OPENHANDS_API_KEY 仅在进程内存持有，绝不落库、不入响应、不入事件、不入日志。
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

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

/**
 * 校验常驻 OpenHands 服务回环地址（§1.1）：空串或空白按未配（undefined），非回环或带账密/查询串/片段启动即拒绝。
 */
export function parseOpenhandsServerUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("不是合法的 URL 地址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("协议只能是 http 或 https");
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error("主机名必须是本机回环（127.0.0.1、::1、[ ::1] 或 localhost）");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("不能带账号和口令");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new Error("不能带查询串或片段");
  }
  const basePath = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${basePath}`;
}

export const openhandsEnvFields = {
  NEXUS_OPENHANDS_SERVER_URL: z.string().optional(),
  NEXUS_OPENHANDS_API_KEY: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? undefined : value)),
  NEXUS_OPENHANDS_REQUEST_TIMEOUT_MS: boundedIntEnv(1000, 120000, 15000),
  NEXUS_OPENHANDS_HEALTH_TIMEOUT_MS: boundedIntEnv(200, 10000, 1500),
};

export interface OpenhandsEnvSlice {
  NEXUS_OPENHANDS_SERVER_URL?: string | undefined;
  NEXUS_OPENHANDS_API_KEY?: string | undefined;
  NEXUS_OPENHANDS_REQUEST_TIMEOUT_MS: number;
  NEXUS_OPENHANDS_HEALTH_TIMEOUT_MS: number;
}

export function openhandsConfigOf(config: OpenhandsEnvSlice): OpenhandsRuntimeConfig {
  return {
    serverUrl: config.NEXUS_OPENHANDS_SERVER_URL,
    apiKey: config.NEXUS_OPENHANDS_API_KEY,
    requestTimeoutMs: config.NEXUS_OPENHANDS_REQUEST_TIMEOUT_MS,
    healthTimeoutMs: config.NEXUS_OPENHANDS_HEALTH_TIMEOUT_MS,
  };
}
