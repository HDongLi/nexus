import { loadEffectiveInternal } from "./project-capabilities.ts";
import { inspectOutboundTree } from "./rpc-inspect.ts";
import {
  emitRpcAudit,
  handleToolsCall,
  handleToolsList,
  replyError,
  replyResult,
  type McpRpcDispatchResult,
} from "./rpc-tools.ts";
import type { McpJsonRpcRequest } from "./schemas.ts";
import type { McpGatewayContext } from "./shared.ts";
import { consumeRpcTokenRateLimit, type AuthenticatedGatewayToken } from "./token-service.ts";

/**
 * 面向外部自带 AI（BYOA）的 MCP JSON-RPC 2.0 方法分派器（2026-12-11 T-0127，设计 §5.2；严守单文件 ≤ 400 行）。
 */

export type { McpRpcDispatchResult };

const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_MCP_PROTOCOL_VERSION = "2025-06-18";

export async function dispatchMcpGatewayRpc(
  ctx: McpGatewayContext,
  auth: AuthenticatedGatewayToken,
  req: McpJsonRpcRequest,
  traceId?: string,
): Promise<McpRpcDispatchResult> {
  await consumeRpcTokenRateLimit(ctx, auth.id);
  const startedMs = Date.now();

  if (req.method.startsWith("notifications/")) {
    if (req.id === undefined) return { kind: "accepted" };
    return replyResult(req.id, {});
  }

  if (req.method === "ping") {
    return replyResult(req.id, {});
  }

  if (req.method === "initialize") {
    const requested =
      typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "";
    const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requested)
      ? requested
      : DEFAULT_MCP_PROTOCOL_VERSION;
    return replyResult(req.id, {
      protocolVersion,
      capabilities: {
        prompts: { listChanged: false },
        tools: { listChanged: false },
      },
      serverInfo: {
        name: "nexus-mcp-gateway",
        version: "1.0.0",
      },
    });
  }

  if (req.method === "prompts/list") {
    const effective = await loadEffectiveInternal(ctx, ctx.deps.db, auth.projectId);
    const prompts = effective.skills.map((skill) => ({
      name: skill.slug,
      title: skill.title,
      description: skill.description,
      arguments: [],
    }));
    return replyResult(req.id, { prompts });
  }

  if (req.method === "prompts/get") {
    const rawName = typeof req.params?.name === "string" ? req.params.name.trim() : "";
    const normalized = rawName.toLowerCase();
    const effective = await loadEffectiveInternal(ctx, ctx.deps.db, auth.projectId);
    const skill = effective.skills.find((item) => item.slug === normalized);
    if (normalized === "" || skill === undefined) {
      await emitRpcAudit(ctx, {
        auth,
        method: "prompts/get",
        targetName: rawName,
        serverSlug: "",
        outcome: "denied",
        startedMs,
        redacted: false,
        hitTypes: [],
        traceId,
      });
      return replyError(req.id, -32602, "当前工程作用域下未启用该 Skill");
    }
    const scanned = inspectOutboundTree(
      { description: skill.description, text: skill.contentMarkdown },
      ctx.deps.inspect,
      auth.projectId,
    );
    const hitTypes = scanned.hits.map((h) => h.type);
    if (scanned.blocked) {
      await emitRpcAudit(ctx, {
        auth,
        method: "prompts/get",
        targetName: skill.slug,
        serverSlug: "",
        outcome: "blocked_out",
        startedMs,
        redacted: false,
        hitTypes,
        traceId,
      });
      return replyError(req.id, -32042, "安检拦截：Skill 内容包含受控凭据，已阻断回传", {
        direction: "out",
        hits: scanned.hits,
      });
    }
    const safe = scanned.value as { description: string; text: string };
    await emitRpcAudit(ctx, {
      auth,
      method: "prompts/get",
      targetName: skill.slug,
      serverSlug: "",
      outcome: scanned.redacted ? "redacted_out" : "ok",
      startedMs,
      redacted: scanned.redacted,
      hitTypes,
      traceId,
    });
    return replyResult(req.id, {
      description: safe.description,
      messages: [
        {
          role: "user",
          content: { type: "text", text: safe.text },
        },
      ],
    });
  }

  if (req.method === "tools/list") {
    return handleToolsList(ctx, auth, req);
  }

  if (req.method === "tools/call") {
    return handleToolsCall(ctx, auth, req, startedMs, traceId);
  }

  return replyError(req.id, -32601, "不支持的 MCP 方法");
}
