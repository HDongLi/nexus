import type { Db } from "@nexus/db";
import { call, type CallOptions, type Reply, type TestApp } from "./kit.ts";
import { signIn } from "./projects.ts";

/**
 * 数据工单集成测试里「以某个人的身份打两族路由」的小抄（2026-12-03，T-0089）：兼容面的路径、登好的一个人、
 * 取件那两条的回应。从 data-jobs-stage.ts 拆出来是为了那个文件不超 400 行；测试照旧从 data-jobs-stage.ts 拿（它转出口）。
 * 只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

export const COMPAT = {
  base: "/api/datajobs",
  export: "/api/datajobs/export",
  download: (seq: number): string => `/api/datajobs/${String(seq)}/download`,
  begin: "/api/datajobs/chunk/begin",
  chunk: "/api/datajobs/chunk",
  finish: "/api/datajobs/chunk/finish",
  abort: "/api/datajobs/chunk/abort",
} as const;

export const HOST = { host: "127.0.0.1:4261" } as const;

/** 查询串：申报长度这类值给数字也行，序列化时转成字符串。 */
export type Query = Record<string, string | number | undefined>;

/** 登好的一个人：编号、cookie，和以这个人的身份打两族路由的短命令（cookie 自动带上）。 */
export interface Person {
  id: string;
  cookie: string;
  /** 发任意请求：给了 body 是 JSON；给了 bytes 是原始字节（Content-Type 自带或 octet-stream）。 */
  request(
    path: string,
    init?: Omit<CallOptions, "cookie"> & { bytes?: Uint8Array | string },
  ): Promise<Reply>;
  /** 兼容面：整包上传。 */
  upload(
    query: Query,
    bytes: Uint8Array | string,
    init?: Omit<CallOptions, "cookie" | "body">,
  ): Promise<Reply>;
  /** 兼容面：整包上传，带指定的请求头（Content-Length 一类）。 */
  uploadWith(
    headers: Record<string, string>,
    query: Query,
    bytes: Uint8Array | string,
  ): Promise<Reply>;
  /** 兼容面：请求导出。 */
  exportJob(
    query: Query,
    params?: unknown,
    init?: Omit<CallOptions, "cookie" | "body">,
  ): Promise<Reply>;
  /** 兼容面：开分片会话。 */
  begin(query: Query, init?: Omit<CallOptions, "cookie" | "body">): Promise<Reply>;
  probe(sid: string): Promise<Reply>;
  append(
    sid: string,
    offset: number,
    bytes: Uint8Array | string,
    init?: Omit<CallOptions, "cookie" | "body">,
  ): Promise<Reply>;
  finish(sid: string, size?: number, init?: Omit<CallOptions, "cookie" | "body">): Promise<Reply>;
  abortSession(sid: string, init?: Omit<CallOptions, "cookie" | "body">): Promise<Reply>;
  /** 兼容面的清单。 */
  compatList(query?: string): Promise<Reply>;
  compatDownload(seq: number, headers?: Record<string, string>): Promise<Reply>;
}

/** 取件那两条的回应：正文是文件的内容，照文本收，不当 JSON 解（kit 的 call 会解，二进制的正文解不了）。 */
export interface FileReply {
  status: number;
  headers: Headers;
  text: string;
  requestId: string;
  /** 失败时的正文（失败体是 JSON）。 */
  error: Reply["error"];
}

/** app.request 的回应翻成 kit 的 Reply。 */
export async function toReply(res: Response): Promise<Reply> {
  const text = await res.text();
  const body = text === "" ? undefined : (JSON.parse(text) as unknown);
  return {
    status: res.status,
    headers: res.headers,
    body,
    error: (body as { error?: Reply["error"] } | undefined)?.error,
    setCookies: res.headers.getSetCookie(),
    requestId: res.headers.get("x-request-id") ?? "",
  };
}

export async function fetchFile(
  app: TestApp["app"],
  path: string,
  init: { cookie: string; headers?: Record<string, string> },
): Promise<FileReply> {
  const res = await app.request(path, {
    headers: { host: HOST.host, ...init.headers, cookie: init.cookie },
  });
  const text = await res.text();
  let error: Reply["error"] = undefined;
  if (res.headers.get("content-type")?.includes("application/json") === true && text !== "") {
    error = (JSON.parse(text) as { error?: Reply["error"] }).error;
  }
  return {
    status: res.status,
    headers: res.headers,
    text,
    requestId: res.headers.get("x-request-id") ?? "",
    error,
  };
}

/** 登一个人（建用户、登录拿 cookie），回以这个人的身份打两族路由的短命令。 */
export async function createPerson(
  db: Db,
  app: TestApp["app"],
  username: string,
  isAdmin = false,
): Promise<Person> {
  const session = await signIn(db, app, username, isAdmin);
  const send = (path: string, init: CallOptions = {}): Promise<Reply> =>
    call(app, path, { ...init, cookie: session.cookie });
  // 原始字节的那几条不走 call()：body 是字节不是 JSON、Content-Type 是 octet-stream；Origin 照样能带（来源校验的用例要用）。
  const raw = async (
    path: string,
    init: {
      bytes?: Uint8Array | string;
      headers?: Record<string, string>;
      method?: string;
      origin?: string;
    },
  ): Promise<Reply> => {
    const headers: Record<string, string> = {
      host: HOST.host,
      ...init.headers,
      cookie: session.cookie,
    };
    if (init.origin !== undefined) headers.origin = init.origin;
    headers["content-type"] ??= "application/octet-stream";
    const init0: RequestInit = { method: init.method ?? "POST", headers };
    if (init.bytes !== undefined) init0.body = init.bytes;
    const res = await app.request(path, init0);
    return toReply(res);
  };
  const query = (q: Query): string => {
    const pairs = Object.entries(q)
      .filter((pair): pair is [string, string | number] => pair[1] !== undefined)
      .map(([key, value]): [string, string] => [key, String(value)]);
    return pairs.length === 0 ? "" : `?${new URLSearchParams(pairs).toString()}`;
  };
  return {
    id: session.user.id,
    cookie: session.cookie,
    request: async (path, init = {}) =>
      init.bytes === undefined
        ? send(path, init)
        : raw(path, {
            ...(init.headers === undefined ? {} : { headers: init.headers }),
            ...(init.origin === undefined ? {} : { origin: init.origin }),
            bytes: init.bytes,
            method: init.method ?? "POST",
          }),
    upload: (q, bytes, init = {}) => raw(`${COMPAT.base}${query(q)}`, { ...init, bytes }),
    uploadWith: (headers, q, bytes) => raw(`${COMPAT.base}${query(q)}`, { bytes, headers }),
    exportJob: (q, params, init = {}) =>
      send(`${COMPAT.export}${query(q)}`, {
        ...init,
        method: "POST",
        ...(params === undefined ? {} : { body: params }),
      }),
    begin: (q, init = {}) => send(`${COMPAT.begin}${query(q)}`, { ...init, method: "POST" }),
    probe: (sid) => send(`${COMPAT.chunk}?sid=${sid}`),
    append: (sid, offset, bytes, init = {}) =>
      raw(`${COMPAT.chunk}?sid=${sid}&offset=${String(offset)}`, { ...init, bytes }),
    finish: (sid, size, init = {}) =>
      send(`${COMPAT.finish}?sid=${sid}${size === undefined ? "" : `&size=${String(size)}`}`, {
        ...init,
        method: "POST",
      }),
    abortSession: (sid, init = {}) =>
      send(`${COMPAT.abort}?sid=${sid}`, { ...init, method: "POST" }),
    compatList: (q = "") => send(`${COMPAT.base}${q}`),
    compatDownload: (seq, headers = {}) => send(COMPAT.download(seq), { headers }),
  };
}
