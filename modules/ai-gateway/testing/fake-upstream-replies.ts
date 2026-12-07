import type http from "node:http";

/** 假上游服务的标准 JSON 与 SSE 回应拼装器（拆自 fake-upstream.ts，铁律 8，2026-12-06）。 */

export function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

export function sendOkStream(
  res: http.ServerResponse,
  path: string,
  echoModel: string,
  promptTokens: number,
  completionTokens: number,
  shouldSendUsage: boolean,
): void {
  const totalTokens = promptTokens + completionTokens;
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  if (path === "/responses") {
    res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "你好" })}\n\n`);
    if (shouldSendUsage) {
      res.write(
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_fake_001",
            model: echoModel,
            usage: {
              input_tokens: promptTokens,
              output_tokens: completionTokens,
              total_tokens: totalTokens,
            },
          },
        })}\n\n`,
      );
    }
    res.end("data: [DONE]\n\n");
    return;
  }
  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl_fake_001",
      model: echoModel,
      choices: [{ index: 0, delta: { content: "你好" }, finish_reason: null }],
    })}\n\n`,
  );
  if (shouldSendUsage) {
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl_fake_001",
        model: echoModel,
        choices: [],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: totalTokens,
        },
      })}\n\n`,
    );
  }
  res.end("data: [DONE]\n\n");
}

export function sendOkJson(
  res: http.ServerResponse,
  path: string,
  echoModel: string,
  promptTokens: number,
  completionTokens: number,
): void {
  const totalTokens = promptTokens + completionTokens;
  if (path === "/embeddings") {
    sendJson(res, 200, {
      object: "list",
      model: echoModel,
      data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
      usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
    });
    return;
  }
  if (path === "/responses") {
    sendJson(res, 200, {
      id: "resp_fake_001",
      model: echoModel,
      output_text: "pong",
      usage: {
        input_tokens: promptTokens,
        output_tokens: completionTokens,
        total_tokens: totalTokens,
      },
    });
    return;
  }
  if (path === "/completions") {
    sendJson(res, 200, {
      id: "cmpl_fake_001",
      model: echoModel,
      choices: [{ text: "pong", index: 0, finish_reason: "stop" }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      },
    });
    return;
  }
  sendJson(res, 200, {
    id: "chatcmpl_fake_001",
    model: echoModel,
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
    },
  });
}
