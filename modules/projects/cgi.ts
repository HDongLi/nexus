import type { GitService } from "./git-request.ts";

/**
 * HTTP 与 CGI 之间的翻译（设计 07「环境变量」「处理函数的次序」，2026-12-02）。纯函数，不碰库、不起进程。
 *
 * `git http-backend` 是一个 CGI 程序：请求头换成环境变量，请求体从它的标准输入进，
 * 它的标准输出先是 CGI 头（`Status: …`、`Content-Type: …`，空行收尾）再是正文。
 * 平台不解析打包数据、不实现协议（规格「实现时定下」）。
 */

/** CGI 头块至多这么多字节：超过了就不是 http-backend 的头，按 Git 那一侧失败处理。 */
export const CGI_HEAD_MAX_BYTES = 16 * 1024;

/** 请求里平台原样翻译给 http-backend 的四个头（设计 07「环境变量」）。没有的请求头不出现。 */
export interface CgiHeaders {
  contentType?: string | undefined;
  contentLength?: string | undefined;
  contentEncoding?: string | undefined;
  gitProtocol?: string | undefined;
}

export interface CgiEnvInput {
  /** 配置项 PROJECTS_ROOT。 */
  root: string;
  /** 裸仓库的路径 `projectRepoPath(root, 编号)`。Windows 上是反斜杠，没关系。 */
  repoPath: string;
  /** 裸仓库相对根目录的那一段（`<编号>.git`），PATH_INFO 要它。 */
  relativeRepo: string;
  /** `info/refs`、`git-upload-pack` 或 `git-receive-pack`。 */
  suffix: GitService | "info/refs";
  method: string;
  /** 请求的查询串原样（不带问号）。 */
  query: string;
  headers: CgiHeaders;
  /** 令牌所属账号的编号，进 REMOTE_USER。 */
  accountId: string;
}

/**
 * 拼出 CGI 的环境变量。
 *
 * 仓库在哪，三样一起给：`GIT_PROJECT_ROOT`、`PATH_INFO`（相对根目录）、`PATH_TRANSLATED`（整个路径加后缀，后缀一律正斜杠）。
 * 2026-12-02 在开发机上用 Node 起真 git（2.52）试过：只给 PATH_TRANSLATED 可行；GIT_PROJECT_ROOT 配了却没给 PATH_INFO
 * 是致命错（标准错误 `GIT_PROJECT_ROOT is set but PATH_INFO is not`，回 500）；三样都给时 git 用的是前两样。
 * 全反斜杠的路径它认不出后缀（`Request not supported`）。设计原先说 `GIT_PROJECT_ROOT` 加 `PATH_INFO` 回 500（`aliased`），
 * 那是在 shell 里试出来的：shell 的路径转换把 `/tmp` 映射到别处，git 的 realpath 对不上才报 aliased；从 Node 起没有这回事。
 * 持续集成是 Linux，同一条代码两头都跑。
 *
 * REMOTE_USER 不是秘密：http-backend 默认只给「已认证」的用户开推送，看的就是这个变量在不在；不设它推送回 403
 * `Service not enabled: 'receive-pack'`（试过）。另一条路是 `-c http.receivepack=true`，多一处配置来路，不用。
 */
export function cgiEnv(input: CgiEnvInput): NodeJS.ProcessEnv {
  return {
    GIT_PROJECT_ROOT: input.root,
    PATH_INFO: `/${input.relativeRepo}/${input.suffix}`,
    PATH_TRANSLATED: `${input.repoPath}/${input.suffix}`,
    REQUEST_METHOD: input.method,
    QUERY_STRING: input.query,
    // 平台的裸仓库里没有 git-daemon-export-ok。
    GIT_HTTP_EXPORT_ALL: "1",
    REMOTE_USER: input.accountId,
    ...(input.headers.contentType === undefined ? {} : { CONTENT_TYPE: input.headers.contentType }),
    // 没有就不给：分块传输的推送没有它，http-backend 读到标准输入结束为止。
    ...(input.headers.contentLength === undefined
      ? {}
      : { CONTENT_LENGTH: input.headers.contentLength }),
    ...(input.headers.contentEncoding === undefined
      ? {}
      : { HTTP_CONTENT_ENCODING: input.headers.contentEncoding }),
    // 第 2 版的协商靠它：拉取的大请求 Git 客户端会压缩，协议版本也在这里。
    ...(input.headers.gitProtocol === undefined
      ? {}
      : { HTTP_GIT_PROTOCOL: input.headers.gitProtocol }),
  };
}

export interface CgiHead {
  /** `Status:` 没有就是 200（CGI 的规定）。 */
  status: number;
  headers: Headers;
  /** 头块之后的字节，是正文的开头。 */
  rest: Uint8Array;
}

/**
 * 标准输出的开头拆成状态码、头和余下的字节。头块还不完整（没见到空行）回 undefined，调用方接着读。
 * 出错时 http-backend 把头块写两遍（CGI 的头，再一份在正文里），只认第一段。
 * 头按 latin1 解：CGI 的头是 ASCII，正文的字节不能动。
 */
export function parseCgiHead(bytes: Uint8Array): CgiHead | undefined {
  const end = blankLineEnd(bytes);
  if (end === undefined) return undefined;
  const head = new Headers();
  let status = 200;
  for (const line of Buffer.from(bytes.subarray(0, end.start)).toString("latin1").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (/^status$/i.test(name)) {
      const code = Number.parseInt(value, 10);
      if (Number.isInteger(code) && code >= 100 && code <= 599) status = code;
    } else head.append(name, value);
  }
  return { status, headers: head, rest: bytes.subarray(end.next) };
}

/** 第一个空行（CRLF CRLF 或 LF LF，也认 LF CRLF）：start 是头块的末尾，next 是正文的开头。 */
function blankLineEnd(bytes: Uint8Array): { start: number; next: number } | undefined {
  const LF = 0x0a;
  const CR = 0x0d;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== LF) continue;
    const next = bytes[i + 1];
    if (next === LF) return { start: i, next: i + 2 };
    if (next === CR && bytes[i + 2] === LF) return { start: i, next: i + 3 };
  }
  return undefined;
}
