import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * 最小参考工程（设计 09「testing/project-server.ts」，2026-12-03 T-0089；规格 DJ-68、DJ-69、DJ-72、DJ-74）。
 * 一个测试用的 HTTP 服务，**按契约独立写**（不从平台的代码里抄请求头的名字）：只认 `X-Nexus-User: nexus-queue` 和
 * `X-Nexus-Role: admin` 两个请求头——平台带对了它就做，不带或带错就 401。
 *
 *   POST /api/ingest   { staged_path, filename }        从 staged_path 读文件（不收字节），回 200
 *   POST /api/export   { out_path, filename, …业务参数 }  往 out_path 写成品，回 200
 *
 * 记下收到的每次调用（方法、路径、请求头、请求体、读到的文件内容）；可按预设演回应：成功、没接入（404）、别的状态码、
 * 挂起到放开或超时、回 200 但不写文件、写一个空文件、写一块等一会儿再写一块。只有集成测试和端到端会 import 它。
 * 交接路径由 resolvePath 换成本机的真路径（集成测试里交接目录落在一个临时目录下）。
 */

/** 一次调用的记录。 */
export interface ProjectCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  /** 解析后的请求体；不是 JSON 是原文。 */
  body: unknown;
  /** 导入时从 staged_path 读到的内容；读不到是 undefined。 */
  staged: Buffer | undefined;
  /** 导出时实际写到 out_path 的字节数；没写是 undefined。 */
  written: number | undefined;
  at: number;
}

/** 一种接口的预设。缺省：导入回 200；导出往 out_path 写 1024 字节再回 200。 */
export interface ProjectBehavior {
  /** 回应的状态码，缺省 200。 */
  status?: number;
  /** 回应的正文，缺省 `{"ok":true}`。 */
  body?: string;
  /** 导出：往 out_path 写这么多字节；noWrite 真时不写（回了 200 却没有成品）。 */
  writeBytes?: number;
  noWrite?: boolean;
  /** 导出：先写第一块、等 writeGapMs、再写第二块（验取件的流式回）。 */
  writeTwice?: [number, number];
  writeGapMs?: number;
  /** 回应之前等这么久（真时间）。 */
  delayMs?: number;
  /** 挂住：直到 release() 放开，或 hangTimeoutMs 到了按 status 回。 */
  hang?: boolean;
  hangTimeoutMs?: number;
}

export interface ProjectServerOptions {
  /** 交接路径换成本机的真路径（平台告诉工程的是服务器上的路径）。不给就原样用。 */
  resolvePath?: (remotePath: string) => string;
  ingest?: ProjectBehavior;
  export?: ProjectBehavior;
}

export interface ProjectServer {
  port: number;
  /** `http://127.0.0.1:<端口>`。 */
  url: string;
  calls: ProjectCall[];
  /** 换一种接口的预设（之后的调用按新预设）。 */
  set(kind: "ingest" | "export", behavior: ProjectBehavior): void;
  /** 放开挂住的那种接口的调用；回放开了几次。 */
  release(kind: "ingest" | "export"): number;
  /** 某种接口至今被调了几次。 */
  count(kind: "ingest" | "export"): number;
  /** 最后一次调用的请求体。 */
  lastBody(kind: "ingest" | "export"): Record<string, unknown> | undefined;
  close(): Promise<void>;
}

/** 把服务器上的绝对路径换到本机一个目录下：`/srv/apps/x/y` → `<root>/srv/apps/x/y`。 */
export const underRoot =
  (root: string) =>
  (remotePath: string): string =>
    join(root, remotePath.replace(/^\/+/, ""));

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

export async function createProjectServer(
  options: ProjectServerOptions = {},
): Promise<ProjectServer> {
  const behaviors: Record<"ingest" | "export", ProjectBehavior> = {
    ingest: options.ingest ?? { status: 200 },
    export: options.export ?? { status: 200, writeBytes: 1024 },
  };
  const hanging: Record<"ingest" | "export", Set<() => void>> = {
    ingest: new Set(),
    export: new Set(),
  };
  const calls: ProjectCall[] = [];
  const resolve = options.resolvePath ?? ((path: string) => path);
  let server: Server | undefined;

  const handle = async (req: IncomingMessage, res: import("node:http").ServerResponse) => {
    const kind =
      req.url === "/api/ingest" ? "ingest" : req.url === "/api/export" ? "export" : undefined;
    if (req.method !== "POST" || kind === undefined) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
      return;
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers))
      if (typeof value === "string") headers[name] = value;
    // 只认这两个头：不带、带错就是 401（契约：工程只信反向代理注入的、和平台直连时自己带的）。
    if (headers["x-nexus-user"] !== "nexus-queue" || headers["x-nexus-role"] !== "admin") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "who are you" }));
      return;
    }
    const raw = await readBody(req);
    let body: unknown = raw.toString("utf8");
    try {
      body = JSON.parse(raw.toString("utf8")) as unknown;
    } catch {
      /* 不是 JSON：原样记着 */
    }
    const record: ProjectCall = {
      method: String(req.method),
      path: String(req.url),
      headers,
      body,
      at: Date.now(),
      staged: undefined,
      written: undefined,
    };
    calls.push(record);
    const behavior = behaviors[kind];
    if (behavior.hang) {
      await new Promise<void>((resolveHang) => {
        const open = (): void => {
          clearTimeout(timer);
          hanging[kind].delete(open);
          resolveHang();
        };
        const timer = setTimeout(open, behavior.hangTimeoutMs ?? 60_000);
        timer.unref();
        hanging[kind].add(open);
      });
    }
    if ((behavior.delayMs ?? 0) > 0) await sleep(behavior.delayMs ?? 0);
    const input = (body ?? {}) as Record<string, unknown>;
    if (kind === "ingest") {
      try {
        const staged = await readFile(resolve(String(input.staged_path ?? "")));
        record.staged = staged;
      } catch {
        record.staged = undefined;
      }
    } else {
      const outPath = resolve(String(input.out_path ?? ""));
      try {
        if (behavior.writeTwice !== undefined) {
          await mkdir(dirname(outPath), { recursive: true });
          await writeFile(outPath, Buffer.alloc(behavior.writeTwice[0], 0x61));
          record.written = behavior.writeTwice[0];
          await sleep(behavior.writeGapMs ?? 300);
          await appendFile(outPath, Buffer.alloc(behavior.writeTwice[1], 0x62));
          record.written = behavior.writeTwice[0] + behavior.writeTwice[1];
        } else if (!behavior.noWrite) {
          await mkdir(dirname(outPath), { recursive: true });
          await writeFile(outPath, Buffer.alloc(behavior.writeBytes ?? 1024, 0x61));
          record.written = behavior.writeBytes ?? 1024;
        }
      } catch {
        record.written = undefined;
      }
    }
    const status = behavior.status ?? 200;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(behavior.body ?? JSON.stringify({ ok: true }));
  };

  await new Promise<void>((resolveListen) => {
    server = createServer((req, res) => {
      void handle(req, res);
    });
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const listening = server;
  if (listening === undefined) throw new Error("参考工程没有起来");
  const address = listening.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    port,
    url: `http://127.0.0.1:${String(port)}`,
    calls,
    set: (kind, behavior) => {
      behaviors[kind] = behavior;
    },
    release(kind) {
      const released = [...hanging[kind]];
      hanging[kind].clear();
      for (const open of released) open();
      return released.length;
    },
    count: (kind) => calls.filter((call) => call.path === `/api/${kind}`).length,
    lastBody: (kind) => {
      const call = calls.filter((item) => item.path === `/api/${kind}`).at(-1);
      return call === undefined ? undefined : (call.body as Record<string, unknown>);
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const set of Object.values(hanging)) for (const open of set) open();
        const listening = server;
        if (listening === undefined) {
          resolveClose();
          return;
        }
        listening.close(() => resolveClose());
        listening.closeAllConnections();
      }),
  };
}
