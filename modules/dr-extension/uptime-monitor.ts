import type { UptimeMonitorItemShape, UptimeMonitorState, UptimeSummaryShape } from "./schemas.ts";

/**
 * 监控工具无关的外部存活监控接口与规范化纯函数（规格 DR-08、DR-15；设计 P6 §3）。
 */

export type UptimeMonitorErrorKind = "timed_out" | "unreachable" | "bad_response" | "aborted";

export class UptimeMonitorError extends Error {
  readonly kind: UptimeMonitorErrorKind;
  readonly status: number | undefined;

  constructor(kind: UptimeMonitorErrorKind, message: string, status?: number) {
    super(message);
    this.name = "UptimeMonitorError";
    this.kind = kind;
    this.status = status;
  }
}

export interface UptimeSnapshot {
  monitors: UptimeMonitorItemShape[];
  summary: UptimeSummaryShape;
}

export interface UptimeMonitorAdapter {
  readonly provider: string;
  fetch(signal?: AbortSignal): Promise<UptimeSnapshot>;
}

const CONTROL_CHARS = /\p{Cc}/gu;
const SQLITE_UTC_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

export function sanitizeMonitorText(raw: unknown, fallback = ""): string {
  if (typeof raw !== "string" && typeof raw !== "number") return fallback;
  const cleaned = String(raw).replace(CONTROL_CHARS, "").trim();
  if (cleaned === "") return fallback;
  return Array.from(cleaned).slice(0, 120).join("");
}

export function normalizeMonitorTimestamp(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  const candidate = SQLITE_UTC_TIME.test(trimmed) ? `${trimmed.replace(" ", "T")}Z` : trimmed;
  const date = new Date(candidate);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "";
}

export function mapKumaStatus(raw: unknown): UptimeMonitorState {
  switch (raw) {
    case 1:
      return "up";
    case 0:
      return "down";
    case 2:
      return "pending";
    case 3:
      return "maintenance";
    default:
      return "unknown";
  }
}

export function summarizeMonitors(monitors: readonly UptimeMonitorItemShape[]): UptimeSummaryShape {
  let up = 0;
  let down = 0;
  let degraded = 0;
  for (const item of monitors) {
    if (item.status === "up") up += 1;
    else if (item.status === "down") down += 1;
    else degraded += 1;
  }
  return { total: monitors.length, up, down, degraded };
}
