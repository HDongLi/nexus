/**
 * 流式 SSE 增量令牌用量解析器与非流式正文用量提取（GW-37，设计 P5「流式 SSE 增量令牌捕获」，2026-12-06）。
 *
 * 彻底修复旧版流式恒记 0 token（B-012）：
 * - 增量 UTF-8 解码并按 \r\n / \n 切行，正确处理跨 chunk 拆分的多字节中文与 JSON。
 * - 单行缓冲上限 256 KiB（超长行如内嵌 base64 跳过该行解析，绝不影响下游字节透传）。
 * - 兼容 Chat/Completions SSE `usage`（prompt_tokens/completion_tokens 或 input_tokens/output_tokens）
 *   与 Responses API `response.completed` 的 `response.usage`；保留流中最后一次非空 usage。
 */

export const DEFAULT_SSE_MAX_LINE_BYTES = 256 * 1024;

export interface ParsedUsage {
  hasUsage: boolean;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** 上游回显的 model（若出现）。 */
  model: string | undefined;
}

export interface SseUsageParser {
  push(chunk: Uint8Array): void;
  finish(): ParsedUsage;
  result(): ParsedUsage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

function extractUsageObject(
  usage: unknown,
): { promptTokens: number; completionTokens: number; totalTokens: number } | undefined {
  if (!isRecord(usage)) return undefined;
  const prompt = nonNegInt(usage.prompt_tokens ?? usage.input_tokens);
  const completion = nonNegInt(usage.completion_tokens ?? usage.output_tokens);
  const total = nonNegInt(usage.total_tokens);
  if (prompt === undefined && completion === undefined && total === undefined) return undefined;
  const promptTokens = prompt ?? 0;
  const completionTokens = completion ?? 0;
  const totalTokens =
    prompt !== undefined || completion !== undefined
      ? promptTokens + completionTokens
      : (total ?? 0);
  return { promptTokens, completionTokens, totalTokens };
}

/** 从非流式 JSON 响应体中提取 token 用量与回显模型名（兼容 Chat/Completions/Embeddings/Responses）。 */
export function extractBodyUsage(json: unknown): ParsedUsage {
  if (!isRecord(json)) {
    return {
      hasUsage: false,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      model: undefined,
    };
  }
  const model =
    typeof json.model === "string" && json.model.trim() !== "" ? json.model.trim() : undefined;
  const extracted =
    extractUsageObject(json.usage) ??
    (isRecord(json.response) ? extractUsageObject(json.response.usage) : undefined);
  if (extracted === undefined) {
    return { hasUsage: false, promptTokens: 0, completionTokens: 0, totalTokens: 0, model };
  }
  return { hasUsage: true, ...extracted, model };
}

export function createSseUsageParser(maxLineBytes = DEFAULT_SSE_MAX_LINE_BYTES): SseUsageParser {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let overflow = false;
  let finished = false;
  let hasUsage = false;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let model: string | undefined;

  function consumeLine(rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (payload === "" || payload === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload) as unknown;
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    if (typeof parsed.model === "string" && parsed.model.trim() !== "") {
      model = parsed.model.trim();
    } else if (
      parsed.type === "response.completed" &&
      isRecord(parsed.response) &&
      typeof parsed.response.model === "string" &&
      parsed.response.model.trim() !== ""
    ) {
      model = parsed.response.model.trim();
    }

    const direct = extractUsageObject(parsed.usage);
    const completed =
      direct ??
      (parsed.type === "response.completed" && isRecord(parsed.response)
        ? extractUsageObject(parsed.response.usage)
        : undefined);
    if (completed !== undefined) {
      hasUsage = true;
      promptTokens = completed.promptTokens;
      completionTokens = completed.completionTokens;
      totalTokens = completed.totalTokens;
    }
  }

  function feedText(text: string): void {
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf("\n", start);
      if (nl === -1) {
        if (!overflow) {
          const piece = text.slice(start);
          if (Buffer.byteLength(buffer, "utf8") + Buffer.byteLength(piece, "utf8") > maxLineBytes) {
            buffer = "";
            overflow = true;
          } else {
            buffer += piece;
          }
        }
        return;
      }
      if (overflow) {
        overflow = false;
        buffer = "";
      } else {
        const piece = text.slice(start, nl);
        if (Buffer.byteLength(buffer, "utf8") + Buffer.byteLength(piece, "utf8") <= maxLineBytes) {
          consumeLine(buffer + piece);
        }
        buffer = "";
      }
      start = nl + 1;
    }
  }

  const snapshot = (): ParsedUsage => ({
    hasUsage,
    promptTokens,
    completionTokens,
    totalTokens,
    model,
  });

  return {
    push(chunk) {
      if (finished || chunk.byteLength === 0) return;
      feedText(decoder.decode(chunk, { stream: true }));
    },
    finish() {
      if (!finished) {
        finished = true;
        feedText(decoder.decode());
        if (!overflow && buffer.length > 0) {
          consumeLine(buffer);
        }
        buffer = "";
        overflow = false;
      }
      return snapshot();
    },
    result: snapshot,
  };
}
