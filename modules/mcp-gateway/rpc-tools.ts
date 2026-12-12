import { decryptUpstreamSecret, formatUpstreamAuthHeader } from "./crypto.ts";
import { gatewayCaseKey, RPC_CALLED, type McpRpcOutcome } from "./events.ts";
import { callUpstreamMcpHttp, McpOutboundError } from "./outbound.ts";
import { loadEffectiveInternal } from "./project-capabilities.ts";
import { inspectInboundArguments, inspectOutboundTree } from "./rpc-inspect.ts";
import {
  formatNamespacedToolName,
  parseNamespacedToolName,
  type EffectiveServerInternal,
} from "./rules.ts";
import type { McpJsonRpcRequest, McpJsonRpcResponse } from "./schemas.ts";
import type { McpGatewayContext } from "./shared.ts";
import type { AuthenticatedGatewayToken } from "./token-service.ts";

/**
 * MCP JSON-RPC 2.0 `tools/list` 聚合与 `tools/call` 代填认证头转发及双向凭据安检（2026-12-11 T-0127，设计 §5.2）。
 */

export type McpRpcDispatchResult =
  | { readonly kind: "accepted" }
  | { readonly kind: "json"; readonly body: McpJsonRpcResponse };

export function replyResult(
  id: string | number | undefined,
  result: Record<string, unknown>,
): McpRpcDispatchResult {
  if (id === undefined) return { kind: "accepted" };
  return { kind: "json", body: { jsonrpc: "2.0", id, result } };
}

export function replyError(
  id: string | number | undefined,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): McpRpcDispatchResult {
  if (id === undefined) return { kind: "accepted" };
  return {
    kind: "json",
    body: {
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    },
  };
}

export async function emitRpcAudit(
  ctx: McpGatewayContext,
  input: {
    auth: AuthenticatedGatewayToken;
    method: string;
    targetName: string;
    serverSlug: string;
    outcome: McpRpcOutcome;
    startedMs: number;
    redacted: boolean;
    hitTypes: readonly string[];
    traceId?: string | undefined;
  },
): Promise<void> {
  const latencyMs = Math.max(0, Date.now() - input.startedMs);
  const isWarn = input.outcome !== "ok" || input.redacted;
  await ctx.emit(
    undefined,
    RPC_CALLED,
    {
      projectId: input.auth.projectId,
      tokenId: input.auth.id,
      tokenPrefix: input.auth.tokenPrefix,
      method: input.method,
      targetName: input.targetName,
      serverSlug: input.serverSlug,
      outcome: input.outcome,
      latencyMs,
      redacted: input.redacted,
      hitTypes: [...input.hitTypes],
      caseKey: gatewayCaseKey(input.auth.projectId),
      title: `MCP 网关调用：${input.method}${input.targetName === "" ? "" : ` (${input.targetName})`} → ${input.outcome}`,
      summary: `令牌 ${input.auth.tokenPrefix} · 耗时 ${String(latencyMs)} ms${input.hitTypes.length > 0 ? ` · 命中凭据类型 ${input.hitTypes.join(",")}` : ""}`,
      severity: isWarn ? "warn" : "info",
    },
    { subject: input.auth.projectId, traceId: input.traceId },
  );
  ctx.notifyEvents();
}

function resolveServerAuthHeader(
  ctx: McpGatewayContext,
  server: EffectiveServerInternal,
): { headerName: string; headerValue: string } | undefined {
  if (server.secretCipher === "") return undefined;
  const plain = decryptUpstreamSecret(server.secretCipher, ctx.cipherKey);
  return formatUpstreamAuthHeader(server.authHeaderName, plain);
}

export async function handleToolsList(
  ctx: McpGatewayContext,
  auth: AuthenticatedGatewayToken,
  req: McpJsonRpcRequest,
): Promise<McpRpcDispatchResult> {
  const effective = await loadEffectiveInternal(ctx, ctx.deps.db, auth.projectId);
  // 严格过滤掉全局受控 stdio 条目：外部 /rpc 网关仅代理远端 http MCP 服务
  const httpServers = effective.servers.filter((srv) => srv.transport === "http");
  const batches = await Promise.all(
    httpServers.map(async (srv) => {
      try {
        const envelope = await callUpstreamMcpHttp({
          url: srv.url,
          payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
          authHeader: resolveServerAuthHeader(ctx, srv),
          timeoutMs: ctx.deps.tuning.upstreamTimeoutMs,
          maxResponseBytes: ctx.deps.tuning.upstreamMaxResponseBytes,
          allowLoopback: ctx.deps.tuning.allowLoopback,
          timers: ctx.deps.timers,
          dnsLookup: ctx.deps.dnsLookup,
        });
        if (envelope.error !== undefined) {
          ctx.deps.log.warn(
            { projectId: auth.projectId, serverSlug: srv.slug, code: envelope.error.code },
            "上游 MCP tools/list 返回业务错误，已跳过",
          );
          return [];
        }
        const rawTools =
          typeof envelope.result === "object" && envelope.result !== null
            ? (envelope.result as Record<string, unknown>).tools
            : undefined;
        if (!Array.isArray(rawTools)) return [];
        const mapped: Array<Record<string, unknown>> = [];
        for (const item of rawTools) {
          if (typeof item !== "object" || item === null) continue;
          const toolObj = item as Record<string, unknown>;
          if (typeof toolObj.name !== "string" || toolObj.name.trim() === "") continue;
          const rawDesc = typeof toolObj.description === "string" ? toolObj.description : "";
          const descScan = inspectOutboundTree(rawDesc, ctx.deps.inspect, auth.projectId);
          const safeDesc = descScan.blocked
            ? "[工具描述已由凭据安检屏蔽]"
            : String(descScan.value ?? "");
          const schemaObj =
            typeof toolObj.inputSchema === "object" &&
            toolObj.inputSchema !== null &&
            !Array.isArray(toolObj.inputSchema)
              ? toolObj.inputSchema
              : { type: "object", properties: {} };
          mapped.push({
            name: formatNamespacedToolName(srv.slug, toolObj.name),
            description: safeDesc,
            inputSchema: schemaObj,
            ...(typeof toolObj.annotations === "object" && toolObj.annotations !== null
              ? { annotations: toolObj.annotations }
              : {}),
          });
        }
        return mapped;
      } catch (err: unknown) {
        const errorKind = err instanceof McpOutboundError ? err.kind : "unexpected";
        ctx.deps.log.warn(
          { projectId: auth.projectId, serverSlug: srv.slug, errorKind },
          "拉取上游 MCP 工具清单失败，已跳过该服务",
        );
        return [];
      }
    }),
  );
  return replyResult(req.id, { tools: batches.flat() });
}

export async function handleToolsCall(
  ctx: McpGatewayContext,
  auth: AuthenticatedGatewayToken,
  req: McpJsonRpcRequest,
  startedMs: number,
  traceId?: string,
): Promise<McpRpcDispatchResult> {
  const rawToolParam = typeof req.params?.name === "string" ? req.params.name : "";
  const parsedName = parseNamespacedToolName(rawToolParam);
  const effective = await loadEffectiveInternal(ctx, ctx.deps.db, auth.projectId);
  const server =
    parsedName === undefined
      ? undefined
      : effective.servers.find(
          (srv) => srv.slug === parsedName.serverSlug && srv.transport === "http",
        );

  if (parsedName === undefined || server === undefined) {
    await emitRpcAudit(ctx, {
      auth,
      method: "tools/call",
      targetName: rawToolParam,
      serverSlug: parsedName?.serverSlug ?? "",
      outcome: "denied",
      startedMs,
      redacted: false,
      hitTypes: [],
      traceId,
    });
    return replyError(req.id, -32602, "当前工程作用域下未启用该 MCP 工具或服务");
  }

  const rawArgs =
    typeof req.params?.arguments === "object" &&
    req.params.arguments !== null &&
    !Array.isArray(req.params.arguments)
      ? (req.params.arguments as Record<string, unknown>)
      : {};

  const inboundScan = inspectInboundArguments(rawArgs, ctx.deps.inspect, auth.projectId);
  if (inboundScan.blocked) {
    await emitRpcAudit(ctx, {
      auth,
      method: "tools/call",
      targetName: rawToolParam,
      serverSlug: server.slug,
      outcome: "blocked_in",
      startedMs,
      redacted: false,
      hitTypes: inboundScan.hits.map((h) => h.type),
      traceId,
    });
    return replyError(req.id, -32042, "安检拦截：工具调用参数疑似包含敏感凭据，已阻断向上游转发", {
      direction: "in",
      hits: inboundScan.hits,
    });
  }

  // 控制芯核统一工具护栏（2026-12-12 T-0137，设计 §5.1）：打上游前执行客观物理可变性裁决，零上游请求拦截。
  if (ctx.deps.evaluateToolGuardrail !== undefined) {
    const decision = await ctx.deps.evaluateToolGuardrail({
      projectId: auth.projectId,
      tokenId: auth.id,
      tokenPrefix: auth.tokenPrefix,
      serverId: server.id,
      serverSlug: server.slug,
      sourceScope: server.sourceScope,
      toolName: rawToolParam,
      rawToolName: parsedName.rawToolName,
      mutability: server.mutability,
      targetObjectTypes: server.targetObjectTypes,
      traceId,
    });
    if (decision.verdict !== "allow") {
      const isDeny = decision.verdict === "deny";
      await emitRpcAudit(ctx, {
        auth,
        method: "tools/call",
        targetName: rawToolParam,
        serverSlug: server.slug,
        outcome: isDeny ? "guardrail_denied" : "approval_required",
        startedMs,
        redacted: false,
        hitTypes: [],
        traceId,
      });
      return replyError(
        req.id,
        isDeny ? -32043 : -32044,
        decision.reason,
        isDeny
          ? { verdict: "deny", ruleId: decision.ruleId, mutability: server.mutability }
          : {
              verdict: "require_approval",
              approvalId: decision.approvalId,
              ruleId: decision.ruleId,
              mutability: server.mutability,
            },
      );
    }
  }

  let envelope;
  try {
    envelope = await callUpstreamMcpHttp({
      url: server.url,
      payload: {
        jsonrpc: "2.0",
        id: req.id ?? 1,
        method: "tools/call",
        params: { name: parsedName.rawToolName, arguments: rawArgs },
      },
      authHeader: resolveServerAuthHeader(ctx, server),
      timeoutMs: ctx.deps.tuning.upstreamTimeoutMs,
      maxResponseBytes: ctx.deps.tuning.upstreamMaxResponseBytes,
      allowLoopback: ctx.deps.tuning.allowLoopback,
      timers: ctx.deps.timers,
      dnsLookup: ctx.deps.dnsLookup,
    });
  } catch (err: unknown) {
    const kind = err instanceof McpOutboundError ? err.kind : "refused";
    const isTimeout = kind === "timeout";
    const isTooLarge = kind === "too_large";
    const outcome: McpRpcOutcome = isTimeout ? "upstream_timeout" : "upstream_error";
    const rpcCode = isTimeout ? -32054 : isTooLarge ? -32013 : -32052;
    const safeMsg = err instanceof McpOutboundError ? err.message : "调用上游 MCP 工具失败";
    await emitRpcAudit(ctx, {
      auth,
      method: "tools/call",
      targetName: rawToolParam,
      serverSlug: server.slug,
      outcome,
      startedMs,
      redacted: false,
      hitTypes: [],
      traceId,
    });
    return replyError(req.id, rpcCode, safeMsg);
  }

  if (envelope.error !== undefined) {
    const errScan = inspectOutboundTree(envelope.error, ctx.deps.inspect, auth.projectId);
    const hitTypes = errScan.hits.map((h) => h.type);
    if (errScan.blocked) {
      await emitRpcAudit(ctx, {
        auth,
        method: "tools/call",
        targetName: rawToolParam,
        serverSlug: server.slug,
        outcome: "blocked_out",
        startedMs,
        redacted: false,
        hitTypes,
        traceId,
      });
      return replyError(req.id, -32042, "安检拦截：上游工具返回内容包含受控凭据，已阻断回传", {
        direction: "out",
        hits: errScan.hits,
      });
    }
    const safeErr = errScan.value as { code: number; message: string; data?: unknown };
    const safeData =
      typeof safeErr.data === "object" && safeErr.data !== null && !Array.isArray(safeErr.data)
        ? (safeErr.data as Record<string, unknown>)
        : undefined;
    await emitRpcAudit(ctx, {
      auth,
      method: "tools/call",
      targetName: rawToolParam,
      serverSlug: server.slug,
      outcome: errScan.redacted ? "redacted_out" : "upstream_error",
      startedMs,
      redacted: errScan.redacted,
      hitTypes,
      traceId,
    });
    return replyError(req.id, safeErr.code, safeErr.message, safeData);
  }

  const outScan = inspectOutboundTree(envelope.result ?? {}, ctx.deps.inspect, auth.projectId);
  const hitTypes = outScan.hits.map((h) => h.type);
  if (outScan.blocked) {
    await emitRpcAudit(ctx, {
      auth,
      method: "tools/call",
      targetName: rawToolParam,
      serverSlug: server.slug,
      outcome: "blocked_out",
      startedMs,
      redacted: false,
      hitTypes,
      traceId,
    });
    return replyError(req.id, -32042, "安检拦截：上游工具返回内容包含受控敏感凭据，已阻断回传", {
      direction: "out",
      hits: outScan.hits,
    });
  }

  const normalizedResult =
    typeof outScan.value === "object" && outScan.value !== null && !Array.isArray(outScan.value)
      ? (outScan.value as Record<string, unknown>)
      : { content: outScan.value };

  await emitRpcAudit(ctx, {
    auth,
    method: "tools/call",
    targetName: rawToolParam,
    serverSlug: server.slug,
    outcome: outScan.redacted ? "redacted_out" : "ok",
    startedMs,
    redacted: outScan.redacted,
    hitTypes,
    traceId,
  });
  return replyResult(req.id, normalizedResult);
}
