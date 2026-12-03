import type { Timers } from "@nexus/timers";
import type { UnansweredReason } from "./events.ts";
import { OutboundError, requestJson } from "./outbound.ts";
import { chatCompletionsUrl, modelsUrl } from "./rules.ts";

/**
 * 问答协议（设计 12「问答协议」，规格 IN-24）：取各家本地引擎都认的那一种——OpenAI 兼容的两个端点，基址就是配置的 url。
 * 这里只有请求的拼法和对出站客户端的一层包装；回应怎么读（引擎名、置信度）在 rules.ts。
 * 旧的本地引擎私有的那套协议不进内核。
 */

/** 一次调用的公共参数：两步（列出模型、问一次）合用同一个超时预算和同一条信号。 */
export interface CallOptions {
  timers: Timers;
  timeoutMs: number;
  signal: AbortSignal;
  /** 回应体上限（字节）。 */
  maxBytes: number;
}

/** 模型层的基址和凭据。凭据只在这里拼进请求头，不进任何日志。 */
export interface ModelEndpoint {
  base: string;
  credential: string;
}

export type ModelCallResult =
  | { ok: true; status: number; json: unknown }
  /** 连不上、非 2xx 是 unreachable；超时是 timeout；回应超上限是 bad-answer；关停时被中止是 aborted（调用方什么都不记）。 */
  | { ok: false; reason: UnansweredReason | "aborted"; status: number | undefined };

/**
 * 固定的提问：请它判断这段文本里有没有真实的凭据，只回一个 JSON 对象。措辞实现时定；单元测试不钉措辞、钉请求的形状。
 */
export const ASK_SYSTEM_PROMPT =
  "你在帮一个开发平台看门。判断下面这段文本里有没有真实的凭据（密码、密钥、令牌、私钥）。" +
  '讨论规则、提到变量名、报错里的词，都不算。只回一个 JSON 对象，形如 {"confidence": 0.9}，' +
  "其中的数是 0 到 1 之间你对「这段文本里有一枚真实凭据」的把握；不要写别的。";

/** 问一次的请求体（设计 12 给的形状）。 */
export function askRequestBody(model: string, text: string): Record<string, unknown> {
  return {
    model,
    stream: false,
    temperature: 0,
    max_tokens: 32,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: ASK_SYSTEM_PROMPT },
      { role: "user", content: text },
    ],
  };
}

function reasonOf(kind: OutboundError["kind"]): UnansweredReason | "aborted" {
  if (kind === "timeout") return "timeout";
  if (kind === "aborted") return "aborted";
  if (kind === "too_large") return "bad-answer";
  return "unreachable";
}

async function call(
  endpoint: ModelEndpoint,
  options: CallOptions,
  request: { url: string; method: "GET" | "POST"; body?: string },
): Promise<ModelCallResult> {
  try {
    const reply = await requestJson({
      url: request.url,
      method: request.method,
      headers: {
        authorization: `Bearer ${endpoint.credential}`,
        accept: "application/json",
        ...(request.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(request.body === undefined ? {} : { body: request.body }),
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      timers: options.timers,
      maxBytes: options.maxBytes,
    });
    if (reply.status < 200 || reply.status >= 300) {
      return { ok: false, reason: "unreachable", status: reply.status };
    }
    return { ok: true, status: reply.status, json: reply.json };
  } catch (err: unknown) {
    if (err instanceof OutboundError) {
      return { ok: false, reason: reasonOf(err.kind), status: err.status };
    }
    throw err;
  }
}

/** 列出模型（探活、认模型）：`GET <基址>/v1/models`。 */
export function listModels(
  endpoint: ModelEndpoint,
  options: CallOptions,
): Promise<ModelCallResult> {
  return call(endpoint, options, { url: modelsUrl(endpoint.base), method: "GET" });
}

/** 问一次：`POST <基址>/v1/chat/completions`。 */
export function askModel(
  endpoint: ModelEndpoint,
  options: CallOptions,
  model: string,
  text: string,
): Promise<ModelCallResult> {
  return call(endpoint, options, {
    url: chatCompletionsUrl(endpoint.base),
    method: "POST",
    body: JSON.stringify(askRequestBody(model, text)),
  });
}
