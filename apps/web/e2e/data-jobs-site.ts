// 「工程的网页」——端到端里照契约独立写的一个最小参考工程（设计 09「端到端」，规格 DJ-68、DJ-69、DJ-72、DJ-81，
// 2026-12-04 T-0090）。一个真的 HTTP 服务，几十行：两个数据接口按契约写（只认 X-Nexus-User: nexus-queue 和
// X-Nexus-Role: admin 两个请求头），另出一张网页——用 fetch 把一个文件整包传给 /api/datajobs?app=…、分片传一个两片的
// 大文件（第二片故意报错偏移拿到 409，回探后续传，收口）、请求导出并带业务参数。不从平台的代码里 import（apps/web 只认
// 契约包、ui-kit 和开发依赖；头名按契约另写一份，才能验平台带对了）。
//
// 它经页面服务器的开发代理挂在页面自己的源下的一个子路径（vite.config.ts 的 E2E_PROJECT_PORT），网页里的 /api/… 是同源的
// /api 代理到后端——和边缘模板的形状一一对应（工程在平台来源下的子路径、/api/ 是平台的）。
// 假的交接执行器「调」那一步直接打这个服务的回环地址（端口写在 <DATA_DIR>/data-jobs/fake-project.json 里，由 data-jobs-kit.ts 写）。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 一次数据接口调用的记录：请求体、导入时读到的文件、导出时写出的成品。 */
export interface ProjectCall {
  kind: "ingest" | "export";
  body: Record<string, unknown>;
  /** 导入：从 staged_path 读到的内容；读不到是 undefined。 */
  staged: Buffer | undefined;
  /** 导出：实际写到 out_path 的成品；没写是 undefined。 */
  artifact: Buffer | undefined;
  at: number;
}

/** 一种接口的预设。缺省：导入回 200；导出往 out_path 写成品再回 200。 */
export interface ProjectBehavior {
  /** 回应的状态码，缺省 200。 */
  status?: number;
  /** 挂住：直到 release() 放开才按 status 回（第 4 步要让一条工单停在「在跑」）。 */
  hang?: boolean;
}

export interface ProjectSite {
  port: number;
  /** 回环地址：假的交接执行器打这里。 */
  url: string;
  /** 页面自己的源下的子路径（末尾带斜杠）：网页从这里出。 */
  path: string;
  calls: ProjectCall[];
  /** 换一种接口的预设（之后的调用按新预设）。 */
  set(kind: "ingest" | "export", behavior: ProjectBehavior): void;
  /** 放开挂住的那种接口的调用；回放开了几次。 */
  release(kind: "ingest" | "export"): number;
  /** 某种接口至今被调了几次。 */
  count(kind: "ingest" | "export"): number;
  close(): Promise<void>;
}

export interface ProjectSiteOptions {
  /** 约定好的端口（e2e/run.ts 探一次，经 E2E_PROJECT_PORT 带进 vite 的开发代理）。 */
  port: number;
  /** 挂在页面源下的子路径。 */
  path: string;
  /** 服务器上的绝对路径换到本机的真路径：交接目录落在假的交接执行器的根下。 */
  resolvePath(remotePath: string): string;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

/** 导出的成品：一行说明加业务参数的原文，后面铺一段固定的填充，让文件有几十 KiB——断点续取才续得出来。 */
export function artifactOf(body: Record<string, unknown>): Buffer {
  const head = `nexus 端到端的导出成品\n业务参数：${JSON.stringify(body)}\n`;
  const filler =
    "0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij\n";
  const lines = Math.ceil((48 * 1024) / filler.length);
  return Buffer.from(head + filler.repeat(lines), "utf8");
}

/**
 * 工程的网页。一个文件输入框、三个按钮、一行行记下来的结果（测试读这个清单等每一步落定）。
 * 「分片上传」把文件按 1 MiB 切片；第二片故意把起点报错 7 个字节（规格 DJ-15、DJ-81 的走查），拿到 409 就回探、从盘上的字节数接着传。
 */
export const PROJECT_PAGE = `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>演示工程的网页</title></head>
<body>
<h1>演示工程的网页</h1>
<p>这个工程挂在平台的来源下，下面的按钮调的都是平台的 /api/datajobs。</p>
<p>
  <input type="file" id="file" aria-label="要传的文件">
  <button type="button" id="whole">整包上传</button>
  <button type="button" id="chunked">分片上传</button>
</p>
<p>
  <input type="text" id="exportName" aria-label="导出的文件名" value="导出成品.xlsx">
  <textarea id="params" aria-label="业务参数" rows="3">{"ids":[1,2],"note":"演示"}</textarea>
  <button type="button" id="export">请求导出</button>
</p>
<ol id="log" aria-label="结果"></ol>
<script>
  const app = new URLSearchParams(location.search).get("app") ?? "";
  const log = (text) => {
    const item = document.createElement("li");
    item.textContent = text;
    document.getElementById("log").append(item);
  };
  const file = () => document.getElementById("file").files[0];
  const json = async (res) => { try { return await res.json(); } catch { return {}; } };
  const fail = (what, res, data) => log(what + "失败：HTTP " + res.status + " " + ((data.error && data.error.code) ?? ""));
  // 查询串是严格对象，多一个键就是 400（规格 DJ-02）：哪条路由带哪些键照旧契约——开单的三条带 app，分片的追加、回探、收口只认 sid（和 offset）。
  const query = (extra) => new URLSearchParams(extra).toString();

  async function uploadWhole() {
    const picked = file();
    if (!picked) return log("先选一个文件");
    const res = await fetch("/api/datajobs?" + query({ app, filename: picked.name }), { method: "POST", body: picked });
    const data = await json(res);
    if (!res.ok) return fail("整包上传", res, data);
    log("整包上传完成：工单 " + data.job + "，" + data.size + " 字节");
  }

  async function uploadChunked() {
    const picked = file();
    if (!picked) return log("先选一个文件");
    const CHUNK = 1024 * 1024;
    const began = await fetch("/api/datajobs/chunk/begin?" + query({ app, filename: picked.name, size: String(picked.size) }), { method: "POST" });
    const opened = await json(began);
    if (!began.ok) return fail("开会话", began, opened);
    const sid = opened.sid;
    let offset = opened.offset;
    let index = 0;
    let sabotaged = false;
    while (offset < picked.size) {
      const end = Math.min(offset + CHUNK, picked.size);
      let claimed = offset;
      if (index === 1 && !sabotaged) { claimed = offset + 7; sabotaged = true; }
      const res = await fetch("/api/datajobs/chunk?" + query({ sid, offset: String(claimed) }), { method: "POST", body: picked.slice(offset, end) });
      const data = await json(res);
      index += 1;
      if (res.status === 409) {
        log("第 " + index + " 片偏移报错：409 " + data.error.code);
        const probe = await fetch("/api/datajobs/chunk?" + query({ sid }));
        const seen = await json(probe);
        log("回探：已收 " + seen.size + " 字节，接着传");
        offset = seen.size;
        continue;
      }
      if (!res.ok) return fail("第 " + index + " 片", res, data);
      offset = data.size;
      log("第 " + index + " 片送达：累计 " + offset + " 字节");
    }
    const fin = await fetch("/api/datajobs/chunk/finish?" + query({ sid }), { method: "POST" });
    const done = await json(fin);
    if (!fin.ok) return fail("收口", fin, done);
    log("分片上传收口：工单 " + done.job + "，" + done.size + " 字节");
  }

  async function exportData() {
    let params;
    try { params = JSON.parse(document.getElementById("params").value); }
    catch { return log("业务参数不是 JSON"); }
    const name = document.getElementById("exportName").value;
    const res = await fetch("/api/datajobs/export?" + query({ app, filename: name }), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
    });
    const data = await json(res);
    if (!res.ok) return fail("请求导出", res, data);
    log("导出已排队：工单 " + data.job);
  }

  document.getElementById("whole").addEventListener("click", () => uploadWhole().catch((e) => log("整包上传出错：" + e.message)));
  document.getElementById("chunked").addEventListener("click", () => uploadChunked().catch((e) => log("分片上传出错：" + e.message)));
  document.getElementById("export").addEventListener("click", () => exportData().catch((e) => log("请求导出出错：" + e.message)));
</script>
</body>
</html>
`;

export async function startProjectSite(options: ProjectSiteOptions): Promise<ProjectSite> {
  const behaviors: Record<"ingest" | "export", ProjectBehavior> = {
    ingest: { status: 200 },
    export: { status: 200 },
  };
  const hanging: Record<"ingest" | "export", Set<() => void>> = {
    ingest: new Set(),
    export: new Set(),
  };
  const calls: ProjectCall[] = [];
  let server: Server | undefined;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const base = options.path.replace(/\/$/, "");
    if ((pathname === base || pathname === `${base}/`) && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PROJECT_PAGE);
      return;
    }
    const kind =
      pathname === "/api/ingest" ? "ingest" : pathname === "/api/export" ? "export" : undefined;
    if (req.method !== "POST" || kind === undefined) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
      return;
    }
    // 只认这两个头（契约 DJ-72）：不带、带错就是 401。平台带对了，这里才会被调到。
    if (req.headers["x-nexus-user"] !== "nexus-queue" || req.headers["x-nexus-role"] !== "admin") {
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
      kind,
      body: (body ?? {}) as Record<string, unknown>,
      staged: undefined,
      artifact: undefined,
      at: Date.now(),
    };
    calls.push(record);
    const behavior = behaviors[kind];
    if (behavior.hang) {
      await new Promise<void>((open) => {
        const timer = setTimeout(() => {
          clearTimeout(timer);
          hanging[kind].delete(open);
          open();
        }, 120_000);
        timer.unref();
        hanging[kind].add(open);
      });
    }
    const input = record.body as Record<string, unknown>;
    if (kind === "ingest") {
      try {
        record.staged = await readFile(options.resolvePath(String(input.staged_path ?? "")));
      } catch {
        record.staged = undefined;
      }
    } else {
      // 往 out_path 直接写，不替平台建目录：契约说「这个目录平台已经建好」。
      try {
        record.artifact = artifactOf(record.body);
        await writeFile(options.resolvePath(String(input.out_path ?? "")), record.artifact);
      } catch {
        record.artifact = undefined;
      }
    }
    res.writeHead(behavior.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  };

  await new Promise<void>((resolveListen) => {
    server = createServer((req, res) => {
      void handle(req, res);
    });
    server.listen(options.port, "127.0.0.1", () => resolveListen());
  });
  const listening = server;
  if (listening === undefined) throw new Error("工程的网页没有起来");

  return {
    port: options.port,
    url: `http://127.0.0.1:${String(options.port)}`,
    path: options.path,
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
    count: (kind) => calls.filter((call) => call.kind === kind).length,
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const set of Object.values(hanging)) for (const open of set) open();
        listening.close(() => resolveClose());
        listening.closeAllConnections();
      }),
  };
}

/** 把服务器上的绝对路径换到本机一个目录下：`/srv/apps/x/y` → `<root>/srv/apps/x/y`（交接目录落真目录的根）。 */
export const underRoot =
  (root: string) =>
  (remotePath: string): string =>
    join(root, remotePath.replace(/^\/+/, ""));
