import http from "node:http";
import type { AddressInfo } from "node:net";
import { sendJson, sendOkJson, sendOkStream } from "./fake-upstream-replies.ts";

/**
 * 仓内假 OpenAI / Ollama 上游服务（规格「通用约定与形状」，设计 P5「testing/fake-upstream.ts」，2026-12-06）。
 * 供进程内集成测试与独立子进程（E2E、代理绕过测试）共用，零同步调用。
 * 独立进程启动：`node modules/ai-gateway/testing/fake-upstream.ts`，首行输出 `listening <port>`。
 */

export type FakeModelsFormat = "openai" | "ollama" | "array";

export type FakeUpstreamMode =
  | {
      kind: "ok";
      promptTokens?: number;
      completionTokens?: number;
      includeStreamUsage?: boolean;
      modelEcho?: string;
    }
  | { kind: "error"; status: number; body?: unknown; rawBody?: string }
  | { kind: "hang" }
  | { kind: "drop" }
  | { kind: "oversized"; bytes?: number }
  | { kind: "manual_sse" };

export interface FakeUpstreamOptions {
  port?: number;
  credential?: string | undefined;
  models?: string[];
  modelsFormat?: FakeModelsFormat;
  modelsStatus?: number;
  modelsHang?: boolean;
  modelsRawBody?: string;
  mode?: FakeUpstreamMode;
}

export interface FakeUpstreamRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: unknown;
}

export interface FakeStreamHandle {
  readonly request: FakeUpstreamRequest;
  push(chunk: string): void;
  end(finalChunk?: string): void;
  destroy(): void;
  readonly closed: Promise<void>;
}

export interface FakeUpstream {
  readonly url: string;
  readonly requests: FakeUpstreamRequest[];
  readonly abortedCount: () => number;
  modelsCalls(): number;
  relayCalls(): number;
  setMode(mode: FakeUpstreamMode): void;
  setModels(options: {
    models?: string[];
    format?: FakeModelsFormat;
    status?: number;
    hang?: boolean;
    rawBody?: string | undefined;
  }): void;
  setCredential(credential: string | undefined): void;
  nextStream(): Promise<FakeStreamHandle>;
  releaseHanging(): void;
  close(): Promise<void>;
}

export async function startFakeUpstream(options: FakeUpstreamOptions = {}): Promise<FakeUpstream> {
  const state = {
    credential: options.credential,
    models: options.models ?? ["fake-text-v1", "fake-vision-v1", "fake-embed-v1"],
    modelsFormat: (options.modelsFormat ?? "openai") as FakeModelsFormat,
    modelsStatus: options.modelsStatus ?? 200,
    modelsHang: options.modelsHang ?? false,
    modelsRawBody: options.modelsRawBody as string | undefined,
    mode: (options.mode ?? { kind: "ok" }) as FakeUpstreamMode,
  };

  const requests: FakeUpstreamRequest[] = [];
  let modelsCallCount = 0;
  let relayCallCount = 0;
  let clientAborts = 0;
  const hanging = new Set<http.ServerResponse>();
  const readyStreams: FakeStreamHandle[] = [];
  const streamWaiters: Array<(handle: FakeStreamHandle) => void> = [];

  const enqueueStream = (handle: FakeStreamHandle): void => {
    const waiter = streamWaiters.shift();
    if (waiter !== undefined) waiter(handle);
    else readyStreams.push(handle);
  };

  const handleModels = (res: http.ServerResponse): void => {
    modelsCallCount += 1;
    if (state.modelsHang) {
      hanging.add(res);
      return;
    }
    if (state.modelsRawBody !== undefined) {
      res.writeHead(state.modelsStatus, { "content-type": "text/plain; charset=utf-8" });
      res.end(state.modelsRawBody);
      return;
    }
    if (state.modelsStatus !== 200) {
      sendJson(res, state.modelsStatus, {
        error: { message: `status ${String(state.modelsStatus)}` },
      });
      return;
    }
    if (state.modelsFormat === "ollama") {
      sendJson(res, 200, { models: state.models.map((name) => ({ name })) });
      return;
    }
    if (state.modelsFormat === "array") {
      sendJson(
        res,
        200,
        state.models.map((id) => ({ id })),
      );
      return;
    }
    sendJson(res, 200, {
      object: "list",
      data: state.models.map((id) => ({ id, object: "model", owned_by: "fake-upstream" })),
    });
  };

  const handleRelay = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    record: FakeUpstreamRequest,
  ): void => {
    relayCallCount += 1;
    const mode = state.mode;
    if (mode.kind === "hang") {
      hanging.add(res);
      req.on("close", () => {
        if (!res.writableEnded) clientAborts += 1;
        hanging.delete(res);
      });
      return;
    }
    if (mode.kind === "drop") {
      res.destroy();
      return;
    }
    if (mode.kind === "oversized") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("x".repeat(mode.bytes ?? 128 * 1024));
      return;
    }
    if (mode.kind === "error") {
      if (mode.rawBody !== undefined) {
        res.writeHead(mode.status, { "content-type": "text/plain; charset=utf-8" });
        res.end(mode.rawBody);
      } else {
        sendJson(
          res,
          mode.status,
          mode.body ?? { error: { message: "upstream error", type: "api_error" } },
        );
      }
      return;
    }

    const parsed =
      typeof record.json === "object" && record.json !== null
        ? (record.json as Record<string, unknown>)
        : {};
    const requestedModel = typeof parsed.model === "string" ? parsed.model : "fake-model";
    if (mode.kind === "manual_sse") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.flushHeaders();
      let resolveClosed: (() => void) | undefined;
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      res.on("close", () => {
        if (!res.writableEnded) clientAborts += 1;
        resolveClosed?.();
      });
      enqueueStream({
        request: record,
        push: (chunk) => {
          if (!res.destroyed && !res.writableEnded) res.write(chunk);
        },
        end: (finalChunk) => {
          if (!res.destroyed && !res.writableEnded) {
            if (finalChunk !== undefined) res.write(finalChunk);
            res.end();
          }
        },
        destroy: () => {
          if (!res.destroyed) res.destroy();
        },
        closed,
      });
      return;
    }

    const promptTokens = mode.promptTokens ?? 12;
    const completionTokens = mode.completionTokens ?? 8;
    const echoModel = mode.modelEcho ?? requestedModel;
    if (parsed.stream === true) {
      const opts =
        typeof parsed.stream_options === "object" && parsed.stream_options !== null
          ? (parsed.stream_options as Record<string, unknown>)
          : undefined;
      const shouldSendUsage =
        mode.includeStreamUsage ?? (record.path === "/responses" || opts?.include_usage === true);
      sendOkStream(res, record.path, echoModel, promptTokens, completionTokens, shouldSendUsage);
      return;
    }
    sendOkJson(res, record.path, echoModel, promptTokens, completionTokens);
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let json: unknown;
      try {
        json = body === "" ? undefined : (JSON.parse(body) as unknown);
      } catch {
        json = undefined;
      }
      const rawPath = (req.url ?? "").split("?")[0] ?? "";
      const path = rawPath.startsWith("/v1/") ? rawPath.slice(3) : rawPath;
      const record: FakeUpstreamRequest = {
        method: req.method ?? "",
        path,
        headers: req.headers,
        body,
        json,
      };
      requests.push(record);

      if (
        state.credential !== undefined &&
        req.headers.authorization !== `Bearer ${state.credential}`
      ) {
        sendJson(res, 401, { error: { message: "invalid api key", type: "authentication_error" } });
        return;
      }
      if (req.method === "GET" && path === "/models") {
        handleModels(res);
        return;
      }
      if (
        req.method === "POST" &&
        (path === "/chat/completions" ||
          path === "/embeddings" ||
          path === "/completions" ||
          path === "/responses")
      ) {
        handleRelay(req, res, record);
        return;
      }
      sendJson(res, 404, { error: { message: "not found" } });
    });
  });

  await new Promise<void>((resolve) =>
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${String(port)}/v1`,
    requests,
    abortedCount: () => clientAborts,
    modelsCalls: () => modelsCallCount,
    relayCalls: () => relayCallCount,
    setMode(mode) {
      state.mode = mode;
    },
    setModels(opts) {
      if (opts.models !== undefined) state.models = opts.models;
      if (opts.format !== undefined) state.modelsFormat = opts.format;
      if (opts.status !== undefined) state.modelsStatus = opts.status;
      if (opts.hang !== undefined) state.modelsHang = opts.hang;
      if ("rawBody" in opts) state.modelsRawBody = opts.rawBody;
    },
    setCredential(credential) {
      state.credential = credential;
    },
    nextStream() {
      const existing = readyStreams.shift();
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<FakeStreamHandle>((resolve) => {
        streamWaiters.push(resolve);
      });
    },
    releaseHanging() {
      for (const res of hanging) if (!res.destroyed) res.destroy();
      hanging.clear();
    },
    close() {
      for (const res of hanging) if (!res.destroyed) res.destroy();
      hanging.clear();
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function main(): Promise<void> {
  const port = Number(process.env.FAKE_UPSTREAM_PORT ?? "0");
  const credential = process.env.FAKE_UPSTREAM_CREDENTIAL;
  const fake = await startFakeUpstream({
    port,
    ...(credential === undefined || credential === "" ? {} : { credential }),
  });
  process.stdout.write(`listening ${new URL(fake.url).port}\n`);
}

if (import.meta.main) void main();
