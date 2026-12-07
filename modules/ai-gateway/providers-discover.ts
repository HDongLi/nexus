import { AiGatewayError, fieldInvalid } from "./codes.ts";
import { OutboundError, requestJson } from "./outbound.ts";
import { lookupCredential, normalizeBaseUrl, parseUpstreamModels } from "./rules.ts";
import type { ProviderRow } from "./schema.ts";
import type { DiscoverModelsInput, DiscoverModelsResult } from "./schemas.ts";
import type { AiGatewayContext } from "./shared.ts";

/**
 * 按表单现值向上游拉取模型清单（GW-15、GW-16，2026-12-06）。
 * 独立拆出以保证 providers.ts 远低于 400 行上限（铁律 8）。
 */
export async function discoverProviderModels(
  ctx: AiGatewayContext,
  input: DiscoverModelsInput,
  signal?: AbortSignal,
): Promise<DiscoverModelsResult> {
  const { db, repo } = ctx.deps;
  let stored: ProviderRow | undefined;
  if (input.providerId !== undefined) {
    stored = await repo.findProviderById(db, input.providerId);
    if (stored === undefined) {
      throw new AiGatewayError(404, "not_found", "找不到指定的上游供应商");
    }
  }
  const rawUrl = input.baseUrl ?? stored?.baseUrl;
  if (rawUrl === undefined) {
    throw fieldInvalid("baseUrl", "请提供上游地址，或指定已保存的供应商");
  }
  const baseUrl = normalizeBaseUrl(rawUrl);
  const apiKeyEnvVar =
    input.apiKeyEnvVar !== undefined ? input.apiKeyEnvVar : (stored?.apiKeyEnvVar ?? "");

  let authHeader: string | undefined;
  if (apiKeyEnvVar !== "") {
    const secret = lookupCredential(apiKeyEnvVar, ctx.deps.env);
    if (secret === undefined) {
      return {
        ok: false,
        latencyMs: 0,
        kind: "missing_credential",
        reason: `凭据环境变量 ${apiKeyEnvVar} 未设置，请在运行平台的进程环境中配置`,
      };
    }
    authHeader = `Bearer ${secret}`;
  }

  const combined =
    signal === undefined ? ctx.shutdownSignal : AbortSignal.any([signal, ctx.shutdownSignal]);
  const startedAt = performance.now();
  try {
    const reply = await requestJson({
      url: `${baseUrl}/models`,
      method: "GET",
      headers: {
        accept: "application/json",
        ...(authHeader === undefined ? {} : { authorization: authHeader }),
      },
      timeoutMs: ctx.deps.tuning.discoverTimeoutMs,
      maxBytes: ctx.deps.tuning.discoverMaxBytes,
      timers: ctx.deps.timers,
      signal: combined,
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (reply.status === 401 || reply.status === 403) {
      return {
        ok: false,
        latencyMs,
        kind: "auth_error",
        status: reply.status,
        reason: "上游拒绝了凭据，请核对环境变量中的密钥是否正确",
      };
    }
    if (reply.status === 404) {
      return {
        ok: false,
        latencyMs,
        kind: "not_found",
        status: 404,
        reason: "上游未提供 /models 端点，连接正常，请在清单中手动填写模型名",
      };
    }
    if (reply.status < 200 || reply.status >= 300) {
      return {
        ok: false,
        latencyMs,
        kind: "http_error",
        status: reply.status,
        reason: `上游返回异常状态码 HTTP ${String(reply.status)}`,
      };
    }
    const models = parseUpstreamModels(reply.json);
    if (models === undefined) {
      return {
        ok: false,
        latencyMs,
        kind: "invalid_response",
        status: reply.status,
        reason: "上游返回的内容不是合法的模型清单 JSON",
      };
    }
    return { ok: true, latencyMs, models, count: models.length };
  } catch (err: unknown) {
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (err instanceof OutboundError) {
      if (err.kind === "timeout") {
        return {
          ok: false,
          latencyMs,
          kind: "timeout",
          reason: "拉取上游模型清单超时（超过 10 秒）",
        };
      }
      if (err.kind === "too_large") {
        return {
          ok: false,
          latencyMs,
          kind: "invalid_response",
          ...(err.status === undefined ? {} : { status: err.status }),
          reason: "上游模型清单响应体超过 1 MiB 上限",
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
