import type { ClientRequest, IncomingMessage } from "node:http";

/**
 * 预览 HTTP 反向代理的请求体限体泵与上游响应 Web ReadableStream 桥（PR-12、PR-13，2026-12-07）。
 * 订阅 AbortSignal 立即 cancel 挂起的 reader.read()，防止客户端流停滞时上游 504/502 死锁。
 */

function writeChunk(req: ClientRequest, chunk: Uint8Array, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted || req.destroyed) {
      reject(new Error("upstream_destroyed"));
      return;
    }
    const ok = req.write(chunk);
    if (ok) {
      resolve();
      return;
    }
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("upstream_closed"));
    };
    const onAbort = (): void => {
      cleanup();
      reject(new Error("request_aborted"));
    };
    const cleanup = (): void => {
      req.off("drain", onDrain);
      req.off("error", onError);
      req.off("close", onClose);
      signal.removeEventListener("abort", onAbort);
    };
    req.once("drain", onDrain);
    req.once("error", onError);
    req.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pumpRequestBody(
  body: ReadableStream<Uint8Array>,
  upstreamReq: ClientRequest,
  maxBytes: number,
  signal: AbortSignal,
): Promise<"ok" | "exceeded" | "aborted" | "upstream_error"> {
  const reader = body.getReader();
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal.aborted) {
    await reader.cancel().catch(() => undefined);
    return "aborted";
  }
  signal.addEventListener("abort", onAbort, { once: true });
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        return "aborted";
      }
      const chunk = await reader.read();
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        return "aborted";
      }
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return "exceeded";
      }
      try {
        await writeChunk(upstreamReq, chunk.value, signal);
      } catch {
        await reader.cancel().catch(() => undefined);
        return signal.aborted ? "aborted" : "upstream_error";
      }
    }
    if (!upstreamReq.destroyed) upstreamReq.end();
    return "ok";
  } catch {
    await reader.cancel().catch(() => undefined);
    return signal.aborted ? "aborted" : "upstream_error";
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function upstreamBodyToWebStream(
  res: IncomingMessage,
  req: ClientRequest,
  onActivity: () => void,
  onDone: () => void,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      res.on("data", (chunk: Buffer) => {
        onActivity();
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      });
      res.once("end", () => {
        try {
          controller.close();
        } catch {
          // 流已关闭。
        }
        onDone();
      });
      res.once("close", onDone);
      res.once("error", (err) => {
        try {
          controller.error(err);
        } catch {
          // 流已终止。
        }
        onDone();
      });
    },
    cancel() {
      res.destroy();
      req.destroy();
      onDone();
    },
  });
}
