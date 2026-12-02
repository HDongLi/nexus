import type { Db } from "@nexus/db";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { sql } from "drizzle-orm";
import type { Composed } from "../compose.ts";
import { call } from "./kit.ts";
import { signIn, type Session } from "./projects.ts";

/**
 * 克隆与推送的集成测试的公用件（设计 07「验证」，2026-12-02 T-0074）：访问令牌的小抄、测试自己用的真 git、
 * 一个起在回环临时端口上的真监听。同一族的另两个文件：把 http-backend 换成 node 桩的在 git-stubs.ts，
 * 原始 HTTP 的小抄（慢发、发一半断开）在 raw-http.ts。
 * `app.request()` 造不出「发一半就断开」和慢发，也拿不到流式响应到达的时刻，所以这些用例要真监听。
 * 只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

export const TOKENS = {
  list: "/api/v1/access-tokens",
  member: (id: string): string => `/api/v1/access-tokens/${id}`,
} as const;

/** 一枚建好的访问令牌：编号和只出现一次的原文。 */
export interface Token {
  id: string;
  secret: string;
}

/** 建一个账号并登录、再建一枚令牌。账号已经在（同一个库里又装了一个应用）就只登录。 */
export async function tokenHolder(
  db: Db,
  app: Composed["app"],
  username: string,
  isAdmin = false,
  tokenName = `${username}-git`,
): Promise<Session & { token: Token }> {
  const session = await signIn(db, app, username, isAdmin);
  const token = await createToken(app, session.cookie, tokenName);
  return { ...session, token };
}

/** 经路由建一枚令牌：201 里带原文。 */
export async function createToken(
  app: Composed["app"],
  cookie: string,
  name: string,
): Promise<Token> {
  const reply = await call(app, TOKENS.list, { method: "POST", cookie, body: { name } });
  const token = (reply.body as { accessToken?: { id?: unknown }; secret?: unknown } | undefined)
    ?.accessToken;
  const secret = (reply.body as { secret?: unknown } | undefined)?.secret;
  if (reply.status !== 201 || typeof token?.id !== "string" || typeof secret !== "string") {
    throw new Error(`建令牌没有回 201：${String(reply.status)} ${JSON.stringify(reply.body)}`);
  }
  return { id: token.id, secret };
}

/** Basic 写法：用户名随意，口令是原文（规格 GA-05）。 */
export function basic(secret: string, username = ""): Record<string, string> {
  return { authorization: `Basic ${Buffer.from(`${username}:${secret}`).toString("base64")}` };
}

/** Bearer 写法。 */
export function bearer(secret: string): Record<string, string> {
  return { authorization: `Bearer ${secret}` };
}

/** 原文的散列：库里存的就是它（规格 GA-28）。 */
export function hashOf(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export interface GitReply {
  status: number;
  headers: Headers;
  /** 正文的原样字节（Git 的打包数据不是 JSON，不走 call()）。 */
  body: Uint8Array;
  text: string;
  requestId: string;
}

/** 打一次 Git 端点：正文原样收成字节，失败时的 JSON 形状交给调用方自己解。 */
export async function gitCall(
  app: Composed["app"],
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: Uint8Array | string } = {},
): Promise<GitReply> {
  const headers = { host: new URL("http://127.0.0.1").host, ...init.headers };
  const res = await app.request(path, {
    method: init.method ?? "GET",
    headers,
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  const body = new Uint8Array(await res.arrayBuffer());
  return {
    status: res.status,
    headers: res.headers,
    body,
    text: new TextDecoder().decode(body),
    requestId: res.headers.get("x-request-id") ?? "",
  };
}

/** 失败回应的形状：`{ error: { code, message, requestId } }`。不是这个形状就抛。 */
export function errorOf(reply: GitReply): { code: string; message: string; requestId: string } {
  const parsed = JSON.parse(reply.text) as {
    error?: { code: string; message: string; requestId: string };
  };
  if (parsed.error === undefined)
    throw new Error(`不是失败的形状：${String(reply.status)} ${reply.text.slice(0, 80)}`);
  return parsed.error;
}

export interface TokenRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  created_at: Date;
  last_used_at: Date | null;
}

/** 直接读令牌表，按创建的先后。 */
export async function tokenRows(db: Db): Promise<TokenRow[]> {
  const rows = await db.execute(
    sql`select id, user_id, name, token_hash, created_at, last_used_at from identity_access_tokens order by created_at, id`,
  );
  return (rows.rows as Array<Record<string, unknown>>).map((row) => ({
    id: row.id as string,
    user_id: row.user_id as string,
    name: row.name as string,
    token_hash: row.token_hash as string,
    created_at: new Date(row.created_at as string),
    last_used_at: row.last_used_at === null ? null : new Date(row.last_used_at as string),
  }));
}

/** 清掉令牌表和令牌的事件。账号不动（登录整个文件只做一回）。 */
export async function clearTokens(db: Db): Promise<void> {
  await db.execute(sql`delete from identity_access_tokens`);
  await db.execute(
    sql`delete from events where source = 'identity' and type like 'identity.token.%'`,
  );
}

// ---- 真监听 ----

export interface Listener {
  port: number;
  /** 一个 Git 客户端用的克隆地址。 */
  gitUrl(slug: string): string;
  url(path: string): string;
  close(): Promise<void>;
}

/**
 * 起在回环的临时端口上的真监听：端口交给系统分配，从 server.address() 读实际的。
 * listen.ts 的 listenWithFallback 回的是它请求的那个端口，请求 0 时拿不到实际分配到的。
 */
export async function listenOnLoopback(app: Composed["app"]): Promise<Listener> {
  const server = serve({
    fetch: app.fetch,
    hostname: "127.0.0.1",
    port: 0,
    overrideGlobalObjects: false,
  }) as Server;
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    gitUrl: (slug) => `http://127.0.0.1:${String(port)}/git/${slug}.git`,
    url: (path) => `http://127.0.0.1:${String(port)}${path}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ---- 测试自己用的真 git ----

export interface GitRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** 起真 git 时 Authorization 之外还要带的头的值（整行 `名字: 值`），比如 `Origin: null`（规格 GA-09）。 */
export interface GitHttpOptions {
  /** 令牌原文：给了就用 Basic 写法带上（用户名空着）。 */
  secret?: string;
  /** 改用 Bearer 写法带令牌。 */
  bearer?: boolean;
  /** Basic 的用户名（规格 GA-05：空着、乱填、填账号名都一样）。 */
  username?: string;
  protocol?: string;
  work: string;
  /** 额外的请求头，整行 `名字: 值`。 */
  headers?: string[];
}

/**
 * 对着 HTTP 地址克隆、推送的 git：令牌经 `-c http.extraHeader="Authorization: Basic …"` 给；
 * `-c credential.helper=` 不碰机器上存的凭据；`GIT_TERMINAL_PROMPT=0` 不许停下来问；作者和提交者每条命令显式给；
 * 机器上的系统配置不读，全局配置换成空文件（起 git 的规矩，设计 07「端到端」）。
 */
export function gitHttp(
  args: readonly string[],
  cwd: string,
  options: GitHttpOptions,
): Promise<GitRun> {
  const config = join(options.work, "empty.gitconfig");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: config,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "tester",
    GIT_AUTHOR_EMAIL: "tester@localhost",
    GIT_COMMITTER_NAME: "tester",
    GIT_COMMITTER_EMAIL: "tester@localhost",
  };
  const authorization =
    options.secret === undefined
      ? []
      : [
          `http.extraHeader=Authorization: ${
            options.bearer === true
              ? `Bearer ${options.secret}`
              : `Basic ${Buffer.from(`${options.username ?? ""}:${options.secret}`).toString("base64")}`
          }`,
        ];
  const flags = [
    "-c",
    "credential.helper=",
    ...(options.protocol === undefined ? [] : ["-c", `protocol.version=${options.protocol}`]),
    ...authorization.map((header) => ["-c", header]).flat(),
    ...(options.headers ?? []).map((header) => ["-c", `http.extraHeader=${header}`]).flat(),
    "-c",
    "core.autocrlf=false",
  ];
  return new Promise((resolve) => {
    execFile(
      "git",
      [...flags, ...args],
      { cwd, env, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

/** 一批用例共用的东西：每个用例一个新的临时目录（当仓库根目录、当工作目录），全部在 afterAll 删掉。 */
export interface Rooms {
  /** 一个新的临时目录，里面放一个空的 gitconfig。 */
  fresh(): Promise<string>;
  removeAll(): Promise<void>;
}

export function rooms(): Rooms {
  const created: string[] = [];
  return {
    async fresh() {
      const dir = await mkdtemp(join(tmpdir(), "nexus-git-"));
      created.push(dir);
      await writeFile(join(dir, "empty.gitconfig"), "");
      return dir;
    },
    async removeAll() {
      for (const dir of created)
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/** 这个进程现在在不在（不抛）。「等它结束」用 projects.ts 的 eventuallyDead。 */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
