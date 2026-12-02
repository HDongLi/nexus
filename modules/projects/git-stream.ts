import { CGI_HEAD_MAX_BYTES, parseCgiHead, type CgiHead } from "./cgi.ts";

/**
 * Git 端点的流式搬运（设计 07「流式与上限」「收进程」，规格 GA-15、GA-18、GA-20，2026-12-02）。
 * 从 git-endpoint.ts 拆出来是为了那个文件不超 400 行；这里只有「一块一块地搬」的几个帮手，不含次序和判定。
 */

/** 标准错误只留末尾这么多字符：进度、钩子的输出都走它，失败时连同请求号写日志。 */
export const STDERR_TAIL = 64 * 1024;
/** 推送请求的开头留这么多字节给事件：命令表在前几行，之后才是打包数据。 */
export const PUSH_PREFIX = 64 * 1024;

/** 中止响应流和请求体流用的那个错。 */
export const ABORTED = new Error("Git 请求已中止");
export const noop = (): void => undefined;

export interface PumpResult {
  bytes: number;
  /** 推送请求的开头（至多 PUSH_PREFIX），事件的目标引用从它读。 */
  prefix: Uint8Array;
  /** closed：请求体读完、标准输入已 end；exceeded：超过上限；aborted：被中止；failed：往标准输入写不进去了。 */
  end: "closed" | "exceeded" | "aborted" | "failed";
  error?: unknown;
}

/** 头块读出来之后剩下的东西：解析好的头，和一条接着往下读的流（头之后到现在的先在里面）。 */
export interface HeadRead {
  parsed: CgiHead;
  /**
   * http-backend 标准输出剩下的部分。有人一直在读——Windows 上管道一满，子进程写标准输出就卡住，也就不再读标准输入，
   * 请求体灌不进去，两头互相等（2026-12-02 集成测试实弹：桩把收到的字节回显，6 块 64 KiB 就卡死）。
   * 响应从这里一块一块取；被中止时置错。
   */
  tail: ReadableStream<Uint8Array>;
}

/**
 * 请求体的流一块一块写进 http-backend 的标准输入，背压靠写返回的 Promise；内存里只留字节数和推送请求的开头（规格 GA-15）。
 * GET 没有请求体，起来就 end()：不给 CONTENT_LENGTH 时 http-backend 读到标准输入结束为止，不 end 它就一直等
 * （设计 07「收进程」第 1 条注意事项）。超过上限就停止读，由调用方结束进程、回 413。
 *
 * 中止时不拆请求体的流（`cancel`）：拆它会把这条连接直接销毁，平台要回的 413、500 就送不到客户端
 * （2026-12-02 集成测试实弹：客户端写剩下的字节时报 ECONNABORTED，一个字节的回应都没收到）。
 * 剩下的字节不再读，留给 node-server 发完响应后的有界排空（至多 500 毫秒、64 MiB）。
 */
export async function pumpBody(
  body: ReadableStream<Uint8Array> | null,
  stdin: WritableStream<Uint8Array>,
  options: { signal: AbortSignal; maxBytes: number; keepPrefix: boolean; onExceeded(): void },
): Promise<PumpResult> {
  const result: PumpResult = { bytes: 0, prefix: new Uint8Array(0), end: "closed" };
  const writer = stdin.getWriter();
  if (body === null) {
    await writer.close().catch(noop);
    return result;
  }
  const reader = body.getReader();
  let onAbort: () => void = noop;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
  });
  options.signal.addEventListener("abort", onAbort, { once: true });
  if (options.signal.aborted) onAbort();
  /** 读一块，被中止就回 undefined。那次读留在原地（不拆流），它日后自己拒绝也有人接。 */
  const read = async (): Promise<Awaited<ReturnType<typeof reader.read>> | undefined> => {
    const pending = reader.read();
    pending.catch(noop);
    return Promise.race([pending, aborted]);
  };
  try {
    for (;;) {
      const chunk = await read();
      if (chunk === undefined) {
        result.end = "aborted";
        void writer.abort(ABORTED).catch(noop);
        return result;
      }
      if (chunk.done) {
        await writer.close();
        return result;
      }
      const value = chunk.value;
      result.bytes += value.byteLength;
      if (result.bytes > options.maxBytes) {
        result.end = "exceeded";
        options.onExceeded();
        void writer.abort(ABORTED).catch(noop);
        return result;
      }
      if (options.keepPrefix) result.prefix = appendCapped(result.prefix, value, PUSH_PREFIX);
      const writing = writer.write(value);
      writing.catch(noop);
      await Promise.race([writing, aborted]);
    }
  } catch (err) {
    result.end = options.signal.aborted ? "aborted" : "failed";
    result.error = err;
    return result;
  } finally {
    options.signal.removeEventListener("abort", onAbort);
  }
}

/**
 * 从标准输出读到第一个空行（至多 CGI_HEAD_MAX_BYTES）。流结束了、被中止了、头块超长了，都回 undefined。
 * 读到头之后不等调用方：剩下的部分由 `follow` 一直读进一条新流。
 */
export async function readCgiHead(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<HeadRead | undefined> {
  const reader = stream.getReader();
  const onAbort = (): void => void reader.cancel(ABORTED).catch(noop);
  signal.addEventListener("abort", onAbort, { once: true });
  let buffer: Uint8Array = new Uint8Array(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted || done) return undefined;
      buffer = append(buffer, value);
      const parsed = parseCgiHead(buffer);
      if (parsed !== undefined) return { parsed, tail: follow(reader, parsed.rest, signal) };
      if (buffer.length > CGI_HEAD_MAX_BYTES) return undefined;
    }
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** 接着读标准输出：头之后的先放进去，之后读到一块放一块，不等谁来取；源头结束就关，被中止就置错。 */
function follow(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  rest: Uint8Array,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const tail = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      if (rest.length > 0) c.enqueue(rest);
    },
  });
  const stop = (): void => {
    try {
      controller?.error(ABORTED);
    } catch {
      // 已经关了或已经置错
    }
    void reader.cancel(ABORTED).catch(noop);
  };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          controller?.close();
          return;
        }
        controller?.enqueue(value);
      }
    } catch (err) {
      try {
        controller?.error(err);
      } catch {
        // 已经关了或已经置错
      }
    }
  })();
  return tail;
}

/** 一直读标准错误，只留末尾 STDERR_TAIL 个字符：不读的话管道满了（约 64 KiB）子进程就卡住。落定在流结束时，回尾巴。 */
export async function drainStderr(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return tail;
      tail = (tail + decoder.decode(value, { stream: true })).slice(-STDERR_TAIL);
    }
  } catch {
    return tail;
  }
}

/** 响应流传完（关了、错了、被取消了）时落定的一个许诺。 */
export function responseDone(): { promise: Promise<void>; finish(): void } {
  let finish = noop;
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}

function append(head: Uint8Array, tail: Uint8Array): Uint8Array {
  const out = new Uint8Array(head.length + tail.length);
  out.set(head);
  out.set(tail, head.length);
  return out;
}

function appendCapped(prefix: Uint8Array, chunk: Uint8Array, cap: number): Uint8Array {
  const room = cap - prefix.length;
  return room <= 0 ? prefix : append(prefix, chunk.subarray(0, room));
}
