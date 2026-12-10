/**
 * 人话多机监控桥的配置校验、环境变量间接令牌读取与 Kuma 响应解析纯函数
 * （2026-12-10 T-0119，设计 3B §1.1–§1.2）。
 */

export type KumaMonitorState = "up" | "down" | "pending" | "maintenance" | "unknown";
export type KumaFetchErrorKind = "timed_out" | "unreachable" | "bad_response";
export type KumaBridgeEventKind =
  | "kuma.service.down"
  | "kuma.service.recovered"
  | "kuma.host.down"
  | "kuma.host.recovered";

export interface KumaServiceMapping {
  monitorId: string;
  projectSlug?: string | undefined;
  label?: string | undefined;
}

export interface KumaBridgeNodeConfig {
  nodeId: string;
  nodeLabel: string;
  baseUrl: string;
  slug: string;
  hostMergeThreshold?: number | undefined;
  services: readonly KumaServiceMapping[];
}

export interface KumaBridgeConfig {
  ingestUrl: string;
  ingestTokenEnv: string;
  source: string;
  pollIntervalMs: number;
  requestTimeoutMs: number;
  failureThreshold: number;
  hostMergeThreshold: number;
  nodes: readonly KumaBridgeNodeConfig[];
}

export interface KumaParsedMonitor {
  id: string;
  name: string;
  status: KumaMonitorState;
}

export type KumaNodeObservation =
  | { reachable: true; monitors: readonly KumaParsedMonitor[] }
  | { reachable: false; errorKind: KumaFetchErrorKind };

const CONTROL_CHARS = /\p{Cc}/gu;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SOURCE_RE = /^[a-z][a-z0-9-]{1,47}$/;
const VISIBLE_ASCII_RE = /^[\x21-\x7e]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeBridgeText(raw: unknown, fallback = ""): string {
  if (typeof raw !== "string" && typeof raw !== "number") return fallback;
  const cleaned = String(raw).replace(CONTROL_CHARS, "").trim();
  return cleaned === "" ? fallback : Array.from(cleaned).slice(0, 120).join("");
}

export function normalizeServiceKey(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized === "" ? "monitor" : normalized;
}

function parseHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function validateKumaBridgeConfig(
  raw: unknown,
): { ok: true; config: KumaBridgeConfig } | { ok: false; problems: string[] } {
  if (!isRecord(raw)) return { ok: false, problems: ["配置文件顶层必须是 JSON 对象"] };
  const problems: string[] = [];

  if ("ingestToken" in raw) {
    problems.push("严禁在配置文件中直接存放明文 ingestToken，请改用 ingestTokenEnv 环境变量名");
  }
  const ingestUrl = parseHttpUrl(raw.ingestUrl);
  if (ingestUrl === null) problems.push("ingestUrl 必须是合法的 http/https 地址");

  const ingestTokenEnv = typeof raw.ingestTokenEnv === "string" ? raw.ingestTokenEnv.trim() : "";
  if (!ENV_NAME_RE.test(ingestTokenEnv) || ingestTokenEnv.startsWith("nx_lit_")) {
    problems.push("ingestTokenEnv 必须是合法的环境变量名（不得填入 nx_lit_ 明文令牌）");
  }

  const source = typeof raw.source === "string" ? raw.source.trim() : "kuma-bridge";
  if (!SOURCE_RE.test(source))
    problems.push("source 格式不合法（需为 2..48 位小写字母数字连字符）");

  const intOption = (
    val: unknown,
    fallback: number,
    min: number,
    max: number,
    label: string,
  ): number => {
    if (val === undefined) return fallback;
    if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
      problems.push(`${label} 必须是 ${String(min)}..${String(max)} 的整数`);
      return fallback;
    }
    return val;
  };

  const pollIntervalMs = intOption(raw.pollIntervalMs, 30_000, 100, 3_600_000, "pollIntervalMs");
  const requestTimeoutMs = intOption(raw.requestTimeoutMs, 5_000, 100, 60_000, "requestTimeoutMs");
  const failureThreshold = intOption(raw.failureThreshold, 2, 1, 10, "failureThreshold");
  const hostMergeThreshold = intOption(raw.hostMergeThreshold, 3, 2, 100, "hostMergeThreshold");

  const nodes: KumaBridgeNodeConfig[] = [];
  const seenNodeIds = new Set<string>();
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    problems.push("nodes 必须是非空数组");
  } else {
    raw.nodes.forEach((entry, idx) => {
      const prefix = `nodes[${String(idx)}]`;
      if (!isRecord(entry)) {
        problems.push(`${prefix} 必须是对象`);
        return;
      }
      const nodeId = sanitizeBridgeText(entry.nodeId);
      const baseUrl = parseHttpUrl(entry.baseUrl);
      const slug = sanitizeBridgeText(entry.slug);
      if (nodeId === "") problems.push(`${prefix}.nodeId 不能为空`);
      else if (seenNodeIds.has(nodeId)) problems.push(`${prefix}.nodeId「${nodeId}」重复`);
      else seenNodeIds.add(nodeId);
      if (baseUrl === null) problems.push(`${prefix}.baseUrl 必须是合法的 http/https 地址`);
      if (slug === "") problems.push(`${prefix}.slug 不能为空`);

      const nodeThreshold =
        entry.hostMergeThreshold === undefined
          ? undefined
          : intOption(
              entry.hostMergeThreshold,
              hostMergeThreshold,
              2,
              100,
              `${prefix}.hostMergeThreshold`,
            );

      const services: KumaServiceMapping[] = [];
      if (entry.services !== undefined) {
        if (!Array.isArray(entry.services)) {
          problems.push(`${prefix}.services 必须是数组`);
        } else {
          for (const svc of entry.services) {
            if (!isRecord(svc) || sanitizeBridgeText(svc.monitorId) === "") continue;
            const projectSlug = sanitizeBridgeText(svc.projectSlug);
            const label = sanitizeBridgeText(svc.label);
            services.push({
              monitorId: sanitizeBridgeText(svc.monitorId),
              ...(projectSlug === "" ? {} : { projectSlug }),
              ...(label === "" ? {} : { label }),
            });
          }
        }
      }
      if (nodeId !== "" && baseUrl !== null && slug !== "") {
        nodes.push({
          nodeId,
          nodeLabel: sanitizeBridgeText(entry.nodeLabel, nodeId),
          baseUrl,
          slug,
          ...(nodeThreshold === undefined ? {} : { hostMergeThreshold: nodeThreshold }),
          services,
        });
      }
    });
  }

  if (problems.length > 0 || ingestUrl === null) return { ok: false, problems };
  return {
    ok: true,
    config: {
      ingestUrl,
      ingestTokenEnv,
      source,
      pollIntervalMs,
      requestTimeoutMs,
      failureThreshold,
      hostMergeThreshold,
      nodes,
    },
  };
}

/** 从环境变量间接读取 nx_lit_ Bearer 令牌，错误提示仅引用变量名、绝不回显令牌正文。 */
export function resolveIngestBearerToken(
  envName: string,
  env: Readonly<Record<string, string | undefined>>,
): { ok: true; token: string } | { ok: false; reason: string } {
  const value = (env[envName] ?? "").trim();
  if (value === "") return { ok: false, reason: `环境变量 ${envName} 未设置或为空` };
  if (!value.startsWith("nx_lit_") || !VISIBLE_ASCII_RE.test(value) || value.length < 16) {
    return { ok: false, reason: `环境变量 ${envName} 不是有效的 nx_lit_ Bearer 令牌格式` };
  }
  return { ok: true, token: value };
}

export function mapKumaStatusCode(raw: unknown): KumaMonitorState {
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

/** 解析 Uptime-Kuma 状态页与心跳 JSON（结构非法返回 null）。 */
export function parseKumaStatusSnapshot(
  statusPage: unknown,
  heartbeat: unknown,
): KumaParsedMonitor[] | null {
  if (!isRecord(statusPage) || !Array.isArray(statusPage.publicGroupList)) return null;
  const hbRecord = isRecord(heartbeat) ? heartbeat : {};
  const heartbeatList = isRecord(hbRecord.heartbeatList) ? hbRecord.heartbeatList : {};
  const monitors: KumaParsedMonitor[] = [];

  for (const rawGroup of statusPage.publicGroupList) {
    if (!isRecord(rawGroup) || !Array.isArray(rawGroup.monitorList)) continue;
    for (const rawMonitor of rawGroup.monitorList) {
      if (!isRecord(rawMonitor)) continue;
      const id = sanitizeBridgeText(rawMonitor.id);
      if (id === "") continue;
      const name = sanitizeBridgeText(rawMonitor.name, id);
      const beats = heartbeatList[id];
      const lastBeat =
        Array.isArray(beats) && beats.length > 0 && isRecord(beats[beats.length - 1])
          ? (beats[beats.length - 1] as Record<string, unknown>)
          : undefined;
      monitors.push({ id, name, status: mapKumaStatusCode(lastBeat?.status) });
    }
  }
  return monitors;
}

export function formatHumanDuration(durationSeconds: number): string {
  const total = Math.max(1, Math.round(durationSeconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${String(hours)} 小时`);
  if (minutes > 0) parts.push(`${String(minutes)} 分`);
  if (seconds > 0 || parts.length === 0) parts.push(`${String(seconds)} 秒`);
  return parts.join(" ");
}
