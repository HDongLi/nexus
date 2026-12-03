import { request as httpRequest } from "node:http";

/**
 * 原始 HTTP 的小抄（设计 07「验证」，2026-12-02 T-0074）：用 node:http 直接发请求，能慢发、能发一半就断开、
 * 能看第一块正文什么时候到。从 git-stage.ts 拆出来是为了那个文件不超 400 行。
 * 只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

export interface RawOptions {
  port: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  /** 请求体的块；给了就一块一块发（没有声明长度，是分块传输），块之间隔 chunkDelayMs。 */
  chunks?: Uint8Array[];
  chunkDelayMs?: number;
  /** 发了几块之后就断开（验「客户端中途断开」）。 */
  abortAfterChunks?: number;
  /** 每发完一块、隔完 chunkDelayMs，先等它落定再发下一块（比如等桩把进程号写出来）。 */
  waitFor?: Promise<unknown>;
  /** 等响应至多这么久，毫秒。 */
  timeoutMs?: number;
  /**
   * 发完就关掉写端（半关，2026-12-03 T-0089 数据工单的收件用例）：声明的长度比发出去的多时，服务端据此判流提前结束，
   * 读的那一头还开着，回应照样收得到。缺省不关（等回应的常规请求）。
   */
  halfClose?: boolean;
}

export interface RawReply {
  status: number;
  headers: Headers;
  /** 正文收齐后的文本；只收了头就断了的是 undefined。 */
  text?: string;
  /** 发请求那一刻的墙上时钟（Date.now()）；下面的时刻都是从发请求算起的毫秒数。 */
  startedAt: number;
  /** 第一块正文到达的时刻，一块都没到是 undefined。 */
  firstChunkAt?: number;
  /** 请求体最后一个字节交出去的时刻。 */
  sentAt?: number;
  endedAt?: number;
  /** 连接被对方断开（读的时候出错）。 */
  reset: boolean;
  /** 请求这一侧出的错（比如剩下的字节没发完，回应已经收到了）。 */
  error?: string;
}

/**
 * 发一个请求。不跟 `call()` 走：那个要等正文收齐，也没有「什么时候到」。
 */
export function rawRequest(options: RawOptions): Promise<RawReply> {
  return new Promise((resolve) => {
    const chunks = options.chunks ?? [];
    const startedAt = Date.now();
    const started = performance.now();
    const reply: RawReply = { status: 0, headers: new Headers(), reset: false, startedAt };
    let index = 0;
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve(reply);
      }
    };
    const timer = setTimeout(() => {
      req.destroy(new Error("等响应超时"));
    }, options.timeoutMs ?? 15_000);
    timer.unref();
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        reply.status = res.statusCode ?? 0;
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers))
          if (typeof value === "string") headers.set(name, value);
        reply.headers = headers;
        const parts: Buffer[] = [];
        const ended = (error?: Error): void => {
          if (error !== undefined) reply.reset = true;
          reply.text = Buffer.concat(parts).toString("utf8");
          reply.endedAt = performance.now() - started;
          clearTimeout(timer);
          finish();
        };
        res.on("data", (part: Buffer) => {
          if (reply.firstChunkAt === undefined) reply.firstChunkAt = performance.now() - started;
          parts.push(part);
        });
        res.on("end", () => ended());
        res.on("error", (err: Error) => ended(err));
        res.on("aborted", () => ended(new Error("aborted")));
      },
    );
    req.on("finish", () => {
      reply.sentAt = performance.now() - started;
    });
    req.on("error", (err) => {
      reply.error = err.message;
      // 回应的头已经到了就等回应结束再说：请求体剩下的字节没发完会在这里报错，回应照收。
      if (reply.status !== 0) return;
      clearTimeout(timer);
      finish();
    });
    const sendNext = (): void => {
      if (settled) return;
      if (index >= chunks.length) {
        req.end();
        if (options.halfClose) req.socket?.end();
        return;
      }
      if (options.abortAfterChunks !== undefined && index >= options.abortAfterChunks) {
        // 发了一半就断开：不等响应。
        req.destroy();
        reply.error = "客户端主动断开";
        finish();
        return;
      }
      const chunk = chunks[index] ?? new Uint8Array();
      index += 1;
      req.write(chunk, () => {
        const next = (): void => {
          setTimeout(sendNext, options.chunkDelayMs ?? 0).unref();
        };
        if (options.waitFor === undefined) return next();
        void options.waitFor.then(next, next);
      });
    };
    sendNext();
  });
}

/** 两个时刻都在才算间隔，不然直接说清楚缺了哪个。 */
export function span(reply: RawReply, from: "firstChunkAt" | "sentAt", to: "endedAt"): number {
  const start = reply[from];
  const end = reply[to];
  if (start === undefined || end === undefined)
    throw new Error(`时刻不全：${from}=${String(start)} ${to}=${String(end)}`);
  return end - start;
}

/** 失败回应的形状：`{ error: { code, message, requestId } }`。 */
export function codeOf(reply: RawReply): { code: string; message: string } {
  return (JSON.parse(reply.text ?? "") as { error: { code: string; message: string } }).error;
}
