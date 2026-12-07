import { AiGatewayError, aiGatewayErrorCodes } from "./codes.ts";
import { OutboundError, type UpstreamResponseHandle } from "./outbound.ts";
import { recordRelayUsageTx } from "./relay-record.ts";
import { combineNotes } from "./rules.ts";
import type { SemaphoreLease } from "./semaphore.ts";
import type { AiGatewayContext } from "./shared.ts";
import { createSseUsageParser, extractBodyUsage } from "./sse-usage.ts";

/**
 * 中继响应收尾：SSE 零缓冲流式透传（全生命周期占并发槽）与非流式 JSON 有界收集（GW-36..GW-40，2026-12-06）。
 */

export interface RelayResponseParams {
  ctx: AiGatewayContext;
  handle: UpstreamResponseHandle;
  lease: SemaphoreLease;
  appSlug: string;
  path: string;
  capability: string;
  targetModel: string;
  providerSlug: string;
  baseNote: string;
  requestId: string;
  startedAt: number;
  onSettled: () => void;
}

function makeErrorResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
): Response {
  return new Response(JSON.stringify({ error: { code, message, requestId } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "x-request-id": requestId },
  });
}

/** 零缓冲 SSE 透传：租约 lease 贯穿整条流，提交账本并释槽后再向调用方发 EOF。 */
export function buildSseRelayResponse(params: RelayResponseParams): Response {
  const { ctx, handle, lease } = params;
  const parser = createSseUsageParser();
  let finalized = false;
  let streamEnded = false;

  const finalize = async (outcome: { status: number; clientAborted: boolean }): Promise<void> => {
    if (finalized) return;
    finalized = true;
    const usage = parser.finish();
    const latencyMs = Math.max(0, Math.round(performance.now() - params.startedAt));
    const note = outcome.clientAborted
      ? combineNotes(params.baseNote, "client_aborted")
      : params.baseNote;
    try {
      await recordRelayUsageTx(ctx, {
        appSlug: params.appSlug,
        path: params.path,
        capability: params.capability,
        model: usage.model ?? params.targetModel,
        providerSlug: params.providerSlug,
        stream: true,
        status: outcome.status,
        latencyMs,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        usageSource: usage.hasUsage ? "upstream_stream" : "unavailable",
        note,
        requestId: params.requestId,
      });
    } finally {
      lease.release();
      params.onSettled();
    }
  };

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      const upstream = handle.stream;
      upstream.on("data", (chunk: Buffer) => {
        parser.push(chunk);
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } catch {
          return;
        }
        if (controller.desiredSize !== null && controller.desiredSize <= 0) upstream.pause();
      });

      upstream.on("end", () => {
        streamEnded = true;
        handle.cleanup();
        void finalize({ status: handle.status, clientAborted: false }).then(() => {
          try {
            controller.close();
          } catch {
            // 已关闭忽略
          }
        });
      });

      const failStream = (err?: Error): void => {
        if (streamEnded) return;
        streamEnded = true;
        const timedOut = handle.timedOut();
        const aborted = handle.aborted();
        handle.destroy();
        const status = timedOut ? 504 : aborted ? 499 : 502;
        void finalize({ status, clientAborted: aborted && !timedOut }).then(() => {
          try {
            controller.error(err ?? new Error("upstream stream closed"));
          } catch {
            // 已关闭忽略
          }
        });
      };

      upstream.on("error", (err: Error) => failStream(err));
      upstream.on("close", () => {
        if (!streamEnded && !upstream.complete) failStream();
      });
    },
    pull() {
      if (!handle.stream.destroyed) handle.stream.resume();
    },
    cancel() {
      streamEnded = true;
      handle.destroy();
      return finalize({ status: 499, clientAborted: true });
    },
  });

  return new Response(readable, {
    status: handle.status,
    headers: {
      "content-type": handle.contentType || "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
      "x-request-id": params.requestId,
    },
  });
}

/** 非流式 2xx 与 4xx/5xx 响应：有界收集正文、落账本、透传或统一错误包装，finally 必释放租约。 */
export async function collectNonStreamRelayResponse(
  params: Omit<RelayResponseParams, "onSettled">,
): Promise<Response> {
  const { ctx, handle, lease } = params;
  try {
    const text = await handle.collectText(ctx.deps.tuning.relayMaxResponseBytes);
    const latencyMs = Math.max(0, Math.round(performance.now() - params.startedAt));
    let parsed: unknown;
    let isJson = false;
    try {
      parsed = JSON.parse(text) as unknown;
      isJson = typeof parsed === "object" && parsed !== null;
    } catch {
      isJson = false;
    }

    if (handle.status >= 200 && handle.status < 300) {
      const usage = extractBodyUsage(parsed);
      await recordRelayUsageTx(ctx, {
        appSlug: params.appSlug,
        path: params.path,
        capability: params.capability,
        model: usage.model ?? params.targetModel,
        providerSlug: params.providerSlug,
        stream: false,
        status: handle.status,
        latencyMs,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        usageSource: usage.hasUsage ? "upstream_body" : "unavailable",
        note: params.baseNote,
        requestId: params.requestId,
      });
      return new Response(text, {
        status: handle.status,
        headers: {
          "content-type": handle.contentType || "application/json; charset=utf-8",
          "x-request-id": params.requestId,
        },
      });
    }

    await recordRelayUsageTx(ctx, {
      appSlug: params.appSlug,
      path: params.path,
      capability: params.capability,
      model: params.targetModel,
      providerSlug: params.providerSlug,
      stream: false,
      status: handle.status,
      latencyMs,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      usageSource: "unavailable",
      note: params.baseNote,
      requestId: params.requestId,
    });
    if (isJson) {
      return new Response(text, {
        status: handle.status,
        headers: {
          "content-type": handle.contentType || "application/json; charset=utf-8",
          "x-request-id": params.requestId,
        },
      });
    }
    return makeErrorResponse(
      handle.status,
      handle.status >= 500 ? aiGatewayErrorCodes.upstreamUnreachable : "invalid_request",
      `上游服务返回错误（HTTP ${String(handle.status)}）`,
      params.requestId,
    );
  } catch (err: unknown) {
    handle.destroy();
    const latencyMs = Math.max(0, Math.round(performance.now() - params.startedAt));
    const kind = err instanceof OutboundError ? err.kind : "refused";
    await recordRelayUsageTx(ctx, {
      appSlug: params.appSlug,
      path: params.path,
      capability: params.capability,
      model: params.targetModel,
      providerSlug: params.providerSlug,
      stream: false,
      status: kind === "timeout" ? 504 : kind === "aborted" ? 499 : 502,
      latencyMs,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      usageSource: "unavailable",
      note: kind === "aborted" ? combineNotes(params.baseNote, "client_aborted") : params.baseNote,
      requestId: params.requestId,
    });
    if (kind === "timeout") {
      throw new AiGatewayError(504, aiGatewayErrorCodes.upstreamTimeout, "等待上游模型响应超时");
    }
    if (kind === "too_large") {
      throw new AiGatewayError(
        502,
        aiGatewayErrorCodes.upstreamUnreachable,
        "上游响应体超过 32 MiB 上限",
      );
    }
    throw new AiGatewayError(502, aiGatewayErrorCodes.upstreamUnreachable, "读取上游响应失败");
  } finally {
    lease.release();
  }
}
