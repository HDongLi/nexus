import { createRealTimers, type TimerHandle, type Timers } from "@nexus/timers";
import http from "node:http";
import https from "node:https";
import type { UptimeMonitorItemShape } from "./schemas.ts";
import {
  mapKumaStatus,
  normalizeMonitorTimestamp,
  sanitizeMonitorText,
  summarizeMonitors,
  UptimeMonitorError,
  type UptimeMonitorAdapter,
  type UptimeSnapshot,
} from "./uptime-monitor.ts";

/**
 * Uptime-Kuma 公开状态页只读客户端（规格 DR-04、DR-15；设计 P6 §3.2）。
 * 并发拉取 /api/status-page/<slug> 与 /api/status-page/heartbeat/<slug>，施加统一超时与 1 MiB 限体，
 * 默认以独立 Agent({ keepAlive: false }) 100% 绕过 HTTP_PROXY/NODE_USE_ENV_PROXY=1，绝不外泄 URL 或正文。
 */

export interface KumaClientLog {
  warn(info: Record<string, unknown>, message: string): void;
}

export interface KumaClientOptions {
  baseUrl: string;
  slug: string;
  timeoutMs?: number | undefined;
  bypassProxy?: boolean | undefined;
  maxBytes?: number | undefined;
  timers?: Timers | undefined;
  log?: KumaClientLog | undefined;
}

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_BYTES = 1_048_576;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 规范化 Uptime-Kuma 公开状态页与心跳响应为脱敏 UptimeSnapshot（纯函数，单测直测）。 */
export function parseKumaPayload(statusPage: unknown, heartbeat: unknown): UptimeSnapshot {
  if (!isRecord(statusPage) || !Array.isArray(statusPage.publicGroupList)) {
    throw new UptimeMonitorError("bad_response", "监控状态页结构不合法");
  }
  const hbRecord = isRecord(heartbeat) ? heartbeat : {};
  const heartbeatList = isRecord(hbRecord.heartbeatList) ? hbRecord.heartbeatList : {};
  const uptimeList = isRecord(hbRecord.uptimeList) ? hbRecord.uptimeList : {};

  const monitors: UptimeMonitorItemShape[] = [];
  for (const rawGroup of statusPage.publicGroupList) {
    if (!isRecord(rawGroup)) continue;
    const groupName = sanitizeMonitorText(rawGroup.name, "");
    const rawList = Array.isArray(rawGroup.monitorList) ? rawGroup.monitorList : [];
    for (const rawMonitor of rawList) {
      if (!isRecord(rawMonitor)) continue;
      const id = sanitizeMonitorText(rawMonitor.id, "");
      if (id === "") continue;
      const name = sanitizeMonitorText(rawMonitor.name, id);
      const beats = heartbeatList[id];
      const lastBeat =
        Array.isArray(beats) && beats.length > 0 && isRecord(beats[beats.length - 1])
          ? (beats[beats.length - 1] as Record<string, unknown>)
          : undefined;
      const rawPing = lastBeat?.ping;
      const pingMs =
        typeof rawPing === "number" && Number.isFinite(rawPing) && rawPing >= 0
          ? Math.round(rawPing)
          : null;
      const rawUptime = uptimeList[`${id}_24`];
      const uptime24h =
        typeof rawUptime === "number" &&
        Number.isFinite(rawUptime) &&
        rawUptime >= 0 &&
        rawUptime <= 1
          ? Math.round(rawUptime * 10_000) / 100
          : null;
      monitors.push({
        id,
        name,
        group: groupName,
        status: mapKumaStatus(lastBeat?.status),
        uptime24h,
        pingMs,
        checkedAt: normalizeMonitorTimestamp(lastBeat?.time),
      });
    }
  }
  return { monitors, summary: summarizeMonitors(monitors) };
}

function getJson(params: {
  url: string;
  bypassProxy: boolean;
  maxBytes: number;
  signal: AbortSignal;
  isTimedOut: () => boolean;
}): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    if (params.signal.aborted) {
      reject(
        new UptimeMonitorError(
          params.isTimedOut() ? "timed_out" : "aborted",
          params.isTimedOut() ? "监控请求超时" : "监控请求已中止",
        ),
      );
      return;
    }
    const target = new URL(params.url);
    const transport = target.protocol === "https:" ? https : http;
    const agent = params.bypassProxy ? new transport.Agent({ keepAlive: false }) : undefined;
    let settled = false;

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      params.signal.removeEventListener("abort", onAbort);
      agent?.destroy();
      cb();
    };

    const classifyFailure = (): UptimeMonitorError => {
      if (params.isTimedOut()) return new UptimeMonitorError("timed_out", "监控请求超时");
      if (params.signal.aborted) return new UptimeMonitorError("aborted", "监控请求已中止");
      return new UptimeMonitorError("unreachable", "无法连接到监控服务");
    };

    const req = transport.request(
      target,
      {
        method: "GET",
        headers: { accept: "application/json" },
        ...(agent === undefined ? {} : { agent }),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish(() => reject(new UptimeMonitorError("unreachable", "监控服务返回重定向", status)));
          return;
        }
        if (status !== 200) {
          res.resume();
          finish(() =>
            reject(new UptimeMonitorError("bad_response", "监控服务返回异常状态码", status)),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size <= params.maxBytes) {
            chunks.push(chunk);
            return;
          }
          res.destroy();
          finish(() =>
            reject(new UptimeMonitorError("bad_response", "监控响应超过体积上限", status)),
          );
        });
        res.on("error", () => finish(() => reject(classifyFailure())));
        res.on("end", () =>
          finish(() => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
            } catch {
              reject(new UptimeMonitorError("bad_response", "监控响应不是合法 JSON", status));
            }
          }),
        );
      },
    );

    const onAbort = (): void => {
      req.destroy(new Error("aborted"));
    };

    req.on("error", () => finish(() => reject(classifyFailure())));
    params.signal.addEventListener("abort", onAbort, { once: true });
    req.end();
  });
}

export function createKumaClient(options: KumaClientOptions): UptimeMonitorAdapter {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const encodedSlug = encodeURIComponent(options.slug);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const bypassProxy = options.bypassProxy ?? true;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timers = options.timers ?? createRealTimers();

  return {
    provider: "uptime-kuma",
    async fetch(externalSignal) {
      if (externalSignal?.aborted === true) {
        throw new UptimeMonitorError("aborted", "监控请求已中止");
      }
      const controller = new AbortController();
      let timedOut = false;
      const onExternalAbort = (): void => controller.abort();
      externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
      const handle: TimerHandle = timers.set(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      try {
        const [statusPage, heartbeat] = await Promise.all([
          getJson({
            url: `${baseUrl}/api/status-page/${encodedSlug}`,
            bypassProxy,
            maxBytes,
            signal: controller.signal,
            isTimedOut: () => timedOut,
          }),
          getJson({
            url: `${baseUrl}/api/status-page/heartbeat/${encodedSlug}`,
            bypassProxy,
            maxBytes,
            signal: controller.signal,
            isTimedOut: () => timedOut,
          }),
        ]);
        return parseKumaPayload(statusPage, heartbeat);
      } catch (err) {
        const wrapped =
          err instanceof UptimeMonitorError
            ? err
            : new UptimeMonitorError("unreachable", "无法连接到监控服务");
        options.log?.warn(
          { provider: "uptime-kuma", kind: wrapped.kind, status: wrapped.status },
          "拉取外部存活监控失败",
        );
        throw wrapped;
      } finally {
        timers.clear(handle);
        externalSignal?.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}
