import {
  builtinCredentialInspection,
  mergeInspectionHits,
  type McpGatewayInspection,
  type McpInspectionHit,
} from "./credential-rules.ts";

/**
 * MCP JSON-RPC 双向凭据树扫描辅助（2026-12-11 T-0127，设计 §5.2）：
 * - 入方向（inspectInboundArguments）：递归扫描全部字符串叶节点与序列化载荷，命中任一敏感凭据即整单阻断外发；
 * - 出方向（inspectOutboundTree）：递归扫描上游返回树全部字符串叶节点，blocked 整单阻断，redacted 原地脱敏为 [REDACTED:<type>]。
 */

const MAX_TREE_DEPTH = 32;

function collectLeafStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > MAX_TREE_DEPTH || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (value !== "") out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectLeafStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string" && v !== "") {
        out.push(v);
        out.push(`${k}=${v}`);
      } else {
        collectLeafStrings(v, out, depth + 1);
      }
    }
  }
}

/** 入方向扫描工具调用参数：命中敏感凭据返回 blocked=true 与合并 hits，上游收到 0 请求。 */
export function inspectInboundArguments(
  args: Record<string, unknown>,
  inspect: McpGatewayInspection,
  projectId: string,
): { blocked: boolean; hits: McpInspectionHit[] } {
  const leaves: string[] = [];
  collectLeafStrings(args, leaves);
  const collected: McpInspectionHit[] = [];
  let blocked = false;

  for (const candidate of leaves) {
    const res = inspect(candidate, "in", projectId);
    const fallback = builtinCredentialInspection(candidate, "in", projectId);
    if (res.verdict !== "passed" || res.hits.length > 0) {
      blocked = true;
      collected.push(...res.hits);
    } else if (fallback.verdict !== "passed" || fallback.hits.length > 0) {
      blocked = true;
      collected.push(...fallback.hits);
    }
  }

  if (!blocked) {
    const serialized = JSON.stringify(args);
    const res = inspect(serialized, "in", projectId);
    const fallback = builtinCredentialInspection(serialized, "in", projectId);
    if (res.verdict !== "passed" || res.hits.length > 0) {
      blocked = true;
      collected.push(...res.hits);
    } else if (fallback.verdict !== "passed" || fallback.hits.length > 0) {
      blocked = true;
      collected.push(...fallback.hits);
    }
  }

  return { blocked, hits: mergeInspectionHits(collected) };
}

export interface OutboundTreeScanResult {
  readonly blocked: boolean;
  readonly redacted: boolean;
  readonly hits: McpInspectionHit[];
  readonly value: unknown;
}

/** 出方向递归扫描并原地（克隆副本）脱敏字符串叶节点。 */
export function inspectOutboundTree(
  root: unknown,
  inspect: McpGatewayInspection,
  projectId: string,
): OutboundTreeScanResult {
  const collected: McpInspectionHit[] = [];
  let blocked = false;
  let redacted = false;

  const walk = (node: unknown, depth: number): unknown => {
    if (blocked || depth > MAX_TREE_DEPTH || node === null || node === undefined) return node;
    if (typeof node === "string") {
      if (node === "") return node;
      const primary = inspect(node, "out", projectId);
      if (primary.verdict === "blocked") {
        blocked = true;
        collected.push(...primary.hits);
        return node;
      }
      if (primary.verdict === "redacted" || primary.hits.length > 0) {
        redacted = true;
        collected.push(...primary.hits);
        return primary.text;
      }
      const fallback = builtinCredentialInspection(node, "out", projectId);
      if (fallback.verdict === "redacted" || fallback.hits.length > 0) {
        redacted = true;
        collected.push(...fallback.hits);
        return fallback.text;
      }
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, depth + 1));
    }
    if (typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = walk(v, depth + 1);
        if (blocked) break;
      }
      return out;
    }
    return node;
  };

  const transformed = walk(root, 0);
  return {
    blocked,
    redacted,
    hits: mergeInspectionHits(collected),
    value: transformed,
  };
}
