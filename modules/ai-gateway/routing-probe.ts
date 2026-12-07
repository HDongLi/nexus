import { AiGatewayError, fieldInvalid } from "./codes.ts";
import { OutboundError, requestJson } from "./outbound.ts";
import {
  cleanRouteParams,
  lookupCredential,
  normalizeCapability,
  truncateCodepoints,
} from "./rules.ts";
import type { ProbeRouteInput, ProbeRouteResult } from "./schemas.ts";
import type { AiGatewayContext } from "./shared.ts";

/**
 * 单令牌能力路由探针（GW-21、GW-22，2026-12-06）。
 * 按表单现值优先，不写入应用用量账本；独立拆出避免 routing.ts 逼近 400 行上限（铁律 8）。
 */
export async function probeGatewayRoute(
  ctx: AiGatewayContext,
  input: ProbeRouteInput,
  requestId: string,
  signal?: AbortSignal,
): Promise<ProbeRouteResult> {
  const { db, repo } = ctx.deps;
  const [configRow, storedRoute] = await Promise.all([
    repo.readConfig(db),
    input.capability === undefined
      ? Promise.resolve(undefined)
      : repo.findRoute(db, normalizeCapability(input.capability) ?? input.capability.toLowerCase()),
  ]);

  const model = input.model !== undefined ? input.model.trim() : storedRoute?.model;
  if (model === undefined) {
    throw fieldInvalid("model", "请填写要测试的模型名，或提供已保存的能力名");
  }

  const explicitProviderId =
    input.providerId !== undefined ? input.providerId : (storedRoute?.providerId ?? null);
  if (input.providerId !== undefined && input.providerId !== null) {
    const explicitProvider = await repo.findProviderById(db, input.providerId);
    if (explicitProvider === undefined) {
      throw new AiGatewayError(404, "not_found", "指定的供应商不存在");
    }
  }

  const effectiveProviderId = explicitProviderId ?? configRow?.defaultProviderId ?? null;
  if (effectiveProviderId === null) {
    return {
      ok: false,
      latencyMs: 0,
      kind: "provider_unconfigured",
      reason: "尚未配置目标供应商或平台缺省供应商",
    };
  }
  const provider = await repo.findProviderById(db, effectiveProviderId);
  if (provider === undefined) {
    return {
      ok: false,
      latencyMs: 0,
      kind: "provider_unconfigured",
      reason: "目标供应商不存在或已被删除",
    };
  }

  let authHeader: string | undefined;
  if (provider.apiKeyEnvVar !== "") {
    const secret = lookupCredential(provider.apiKeyEnvVar, ctx.deps.env);
    if (secret === undefined) {
      return {
        ok: false,
        latencyMs: 0,
        kind: "missing_credential",
        reason: `凭据环境变量 ${provider.apiKeyEnvVar} 未设置`,
      };
    }
    authHeader = `Bearer ${secret}`;
  }

  const params = cleanRouteParams(input.params ?? storedRoute?.params);
  const probeBody: Record<string, unknown> = {
    model,
    max_tokens: 1,
    stream: false,
    messages: [{ role: "user", content: "ping" }],
  };
  if (params.temperature !== undefined) probeBody.temperature = params.temperature;
  if (params.top_p !== undefined) probeBody.top_p = params.top_p;

  const combined =
    signal === undefined ? ctx.shutdownSignal : AbortSignal.any([signal, ctx.shutdownSignal]);
  const startedAt = performance.now();
  try {
    const reply = await requestJson({
      url: `${provider.baseUrl}/chat/completions`,
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(authHeader === undefined ? {} : { authorization: authHeader }),
      },
      body: JSON.stringify(probeBody),
      timeoutMs: ctx.deps.tuning.probeRouteTimeoutMs,
      maxBytes: ctx.deps.tuning.probeRouteMaxBytes,
      timers: ctx.deps.timers,
      signal: combined,
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (reply.status < 200 || reply.status >= 300) {
      ctx.deps.log.warn(
        { requestId, providerSlug: provider.slug, status: reply.status },
        "AI 网关单令牌路由探针收到上游错误",
      );
      return {
        ok: false,
        latencyMs,
        kind: "http_error",
        status: reply.status,
        reason:
          reply.status === 401 || reply.status === 403
            ? "上游拒绝了凭据，请核对环境变量中的密钥"
            : `上游返回错误状态码 HTTP ${String(reply.status)}`,
      };
    }
    if (typeof reply.json !== "object" || reply.json === null || Array.isArray(reply.json)) {
      return {
        ok: false,
        latencyMs,
        kind: "invalid_response",
        status: reply.status,
        reason: "上游返回的探针回应不是合法的 JSON 对象",
      };
    }
    const obj = reply.json as Record<string, unknown>;
    const echoModel =
      typeof obj.model === "string" && obj.model.trim() !== "" ? obj.model.trim() : model;
    const responseId = typeof obj.id === "string" ? truncateCodepoints(obj.id, 40) : "";
    return { ok: true, latencyMs, model: echoModel, responseId };
  } catch (err: unknown) {
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (err instanceof OutboundError) {
      if (err.kind === "timeout") {
        return {
          ok: false,
          latencyMs,
          kind: "timeout",
          reason: "单令牌探测超时（超过 30 秒）",
        };
      }
      if (err.kind === "too_large") {
        return {
          ok: false,
          latencyMs,
          kind: "invalid_response",
          ...(err.status === undefined ? {} : { status: err.status }),
          reason: "上游探测回应超过 64 KiB 上限",
        };
      }
    }
    return {
      ok: false,
      latencyMs,
      kind: "unreachable",
      reason: "无法连接上游服务，请检查地址与网络连通性",
    };
  }
}
