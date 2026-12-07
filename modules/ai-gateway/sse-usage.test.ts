import { describe, expect, it } from "vitest";
import { createSseUsageParser, extractBodyUsage } from "./sse-usage.ts";

describe("SSE 增量令牌解析器（GW-37）", () => {
  it("正确处理跨 chunk 拆分的多字节中文与 JSON 帧", () => {
    const parser = createSseUsageParser();
    const raw =
      'data: {"id":"1","model":"gpt-real","choices":[{"delta":{"content":"你好世界🚀"}}]}\n\n' +
      'data: {"id":"1","model":"gpt-real","choices":[],"usage":{"prompt_tokens":15,"completion_tokens":25,"total_tokens":40}}\n\n' +
      "data: [DONE]\n\n";
    const bytes = Buffer.from(raw, "utf8");
    // 故意按 3 字节切块，横穿多字节 UTF-8 字符边界
    for (let i = 0; i < bytes.length; i += 3) {
      parser.push(bytes.subarray(i, i + 3));
    }
    expect(parser.finish()).toEqual({
      hasUsage: true,
      promptTokens: 15,
      completionTokens: 25,
      totalTokens: 40,
      model: "gpt-real",
    });
  });

  it("多帧累计 usage 保留最后一次非空值，兼容 CRLF 与畸形行跳过", () => {
    const parser = createSseUsageParser();
    const raw =
      "event: message\r\n" +
      "data: {not-valid-json}\r\n\r\n" +
      'data: {"usage":{"prompt_tokens":10,"completion_tokens":3}}\r\n\r\n' +
      'data: {"usage":{"prompt_tokens":10,"completion_tokens":9}}\r\n\r\n' +
      "data: [DONE]\r\n";
    parser.push(Buffer.from(raw, "utf8"));
    expect(parser.finish()).toEqual({
      hasUsage: true,
      promptTokens: 10,
      completionTokens: 9,
      totalTokens: 19,
      model: undefined,
    });
  });

  it("解析 Responses API 的 response.completed.response.usage", () => {
    const parser = createSseUsageParser();
    const raw =
      'data: {"type":"response.output_text.delta","delta":"ok"}\n\n' +
      'data: {"type":"response.completed","response":{"id":"resp_1","model":"resp-m1","usage":{"input_tokens":42,"output_tokens":18,"total_tokens":60}}}\n\n';
    parser.push(Buffer.from(raw, "utf8"));
    expect(parser.finish()).toEqual({
      hasUsage: true,
      promptTokens: 42,
      completionTokens: 18,
      totalTokens: 60,
      model: "resp-m1",
    });
  });

  it("超长数据行安全跳过且不影响后续 usage 帧捕获", () => {
    const parser = createSseUsageParser(128);
    const huge = `data: {"choices":[{"delta":{"content":"${"x".repeat(500)}"}}]}\n\n`;
    const tail = 'data: {"model":"m2","usage":{"prompt_tokens":5,"completion_tokens":7}}\n';
    parser.push(Buffer.from(huge + tail, "utf8"));
    expect(parser.finish()).toEqual({
      hasUsage: true,
      promptTokens: 5,
      completionTokens: 7,
      totalTokens: 12,
      model: "m2",
    });
  });

  it("上游无 usage 时回 hasUsage=false 与全 0", () => {
    const parser = createSseUsageParser();
    parser.push(
      Buffer.from('data: {"choices":[{"delta":{"content":"hi"}}]}\ndata: [DONE]\n', "utf8"),
    );
    expect(parser.finish()).toEqual({
      hasUsage: false,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      model: undefined,
    });
  });
});

describe("非流式正文用量提取（GW-37）", () => {
  it("兼容 Chat、Embeddings（无 completion_tokens）与 Responses", () => {
    expect(
      extractBodyUsage({
        model: "m-chat",
        usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 },
      }),
    ).toEqual({
      hasUsage: true,
      promptTokens: 11,
      completionTokens: 22,
      totalTokens: 33,
      model: "m-chat",
    });

    expect(
      extractBodyUsage({
        model: "m-embed",
        usage: { prompt_tokens: 17, total_tokens: 17 },
      }),
    ).toEqual({
      hasUsage: true,
      promptTokens: 17,
      completionTokens: 0,
      totalTokens: 17,
      model: "m-embed",
    });

    expect(
      extractBodyUsage({
        model: "m-resp",
        usage: { input_tokens: 30, output_tokens: 10 },
      }),
    ).toEqual({
      hasUsage: true,
      promptTokens: 30,
      completionTokens: 10,
      totalTokens: 40,
      model: "m-resp",
    });

    expect(extractBodyUsage({ choices: [] })).toEqual({
      hasUsage: false,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      model: undefined,
    });
  });
});
