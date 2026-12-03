import { connect } from "node:net";
import type { Reply } from "./kit.ts";
import { putFile } from "./project-docs-data.ts";
import { rawRequest, type RawReply } from "./raw-http.ts";
import {
  DOCS,
  uploadPath,
  type Person,
  type ProjectDocsStage,
  type Send,
} from "./project-docs-stage.ts";

/**
 * 十八条路由逐条打的小抄（规格 PD-37、PD-42、PD-05、PD-10 的验收都拿它，2026-12-03 T-0091）：每条一个合法的请求，
 * 入参是发送身份、工程编号、一条上传的编号。另有原始 HTTP 追加一片的小抄（真监听的服务才造得出慢发和断开）。
 * 只有集成测试会 import 它。
 */

export const OCTET = { "content-type": "application/octet-stream", "content-length": "3" };
export const BYTES = new Uint8Array([1, 2, 3]);

export type Step = [string, (send: Send, projectId: string, uploadId: string) => Promise<Reply>];

/** 十八条路由各打一次（入参都合法）。追加、收口、放弃三条用传入的上传编号。 */
export const EIGHTEEN: Step[] = [
  ["列目录", (send, p) => send(DOCS(p).entries)],
  ["子文件夹", (send, p) => send(`${DOCS(p).tree}`)],
  [
    "新建目录",
    (send, p) => send(DOCS(p).directories, { method: "POST", body: { path: "新文件夹" } }),
  ],
  ["新建文件", (send, p) => send(DOCS(p).files, { method: "POST", body: { path: "新文件.txt" } })],
  [
    "改名",
    (send, p) =>
      send(DOCS(p).entries, { method: "PATCH", body: { path: "r.txt", name: "r2.txt" } }),
  ],
  [
    "复制",
    (send, p) =>
      send(DOCS(p).copy, { method: "POST", body: { path: "b.txt", destination: "备份" } }),
  ],
  [
    "移动",
    (send, p) =>
      send(DOCS(p).move, { method: "POST", body: { path: "c.txt", destination: "备份" } }),
  ],
  ["删除", (send, p) => send(`${DOCS(p).entries}?path=d.txt`, { method: "DELETE" })],
  ["下载", (send, p) => send(`${DOCS(p).download}?path=b.txt`)],
  ["读文本", (send, p) => send(`${DOCS(p).content}?path=b.txt`)],
  [
    "写文本",
    (send, p) => send(DOCS(p).content, { method: "PUT", body: { path: "b.txt", content: "v2" } }),
  ],
  ["搜索", (send, p) => send(`${DOCS(p).search}?q=b`)],
  ["给出位置", (send, p) => send(DOCS(p).location)],
  ["探测", (send, p) => send(`${DOCS(p).uploads}?path=e.bin`)],
  [
    "开传",
    (send, p) => send(DOCS(p).uploads, { method: "POST", body: { path: "f.bin", size: 3 } }),
  ],
  [
    "追加一片",
    (send, p, u) =>
      send(`${DOCS(p).uploads}/${u}/chunks?offset=0`, {
        method: "POST",
        headers: OCTET,
        rawBody: BYTES,
      }),
  ],
  ["收口", (send, p, u) => send(`${DOCS(p).uploads}/${u}/finish`, { method: "POST", body: {} })],
  ["放弃", (send, p, u) => send(`${DOCS(p).uploads}/${u}/fail`, { method: "POST", body: {} })],
];

/** 开传回应里那条上传的编号。 */
export function uploadIdOf(reply: Reply): string {
  const upload = (reply.body as { upload: { id: string } | null }).upload;
  if (upload === null || upload === undefined) throw new Error("这个回应里没有上传记录");
  return upload.id;
}

/**
 * 盘上放 b、c、d、r 四个文件，再用甲的身份开一条 e.bin 的上传（申报 3 字节、还没追加），回工程编号和那条上传的编号。
 * 十八条里改名、复制、移动、删除、下载、读写文本用的就是这几个文件；追加、收口用这条上传。
 */
export async function docsFixture(
  stage: ProjectDocsStage,
  slug: string,
): Promise<{ projectId: string; uploadId: string }> {
  const { alice } = stage;
  const projectId = await alice.newProject(slug);
  await putFile(stage.root, projectId, "b.txt", "b");
  await putFile(stage.root, projectId, "c.txt", "c");
  await putFile(stage.root, projectId, "d.txt", "d");
  await putFile(stage.root, projectId, "r.txt", "r");
  const begun = await alice.begin(projectId, "e.bin", 3);
  return { projectId, uploadId: uploadIdOf(begun) };
}

export async function eighteen(
  send: Send,
  projectId: string,
  uploadId: string,
): Promise<Record<string, Reply>> {
  const out: Record<string, Reply> = {};
  for (const [name, step] of EIGHTEEN) out[name] = await step(send, projectId, uploadId);
  return out;
}

/** 去掉请求号之后的回应：状态码加失败体（requestId 抹平）。 */
export function stripped(reply: Reply | undefined): unknown {
  return reply === undefined
    ? undefined
    : { status: reply.status, error: { ...reply.error, requestId: "x" } };
}

// ---- 原始 HTTP ----

/** 等一个异步条件成立（断开之后服务端收尾要一小会儿），至多 5 秒。 */
export async function untilTrue(probe: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!(await probe())) {
    if (performance.now() > deadline) throw new Error("等不到服务端把断开的那一片收尾");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * 原始 HTTP 追加一片：缺省带 Content-Length；withLength 设假就是分块传输。chunks 一块一块发，中间可以停 chunkDelayMs，
 * 发了 abortAfterChunks 块就把连接掐了。
 */
export function rawChunk(
  port: number,
  who: Person,
  projectId: string,
  uploadId: string,
  offset: number,
  chunks: Uint8Array[],
  more: {
    replace?: boolean;
    withLength?: boolean;
    abortAfterChunks?: number;
    chunkDelayMs?: number;
  } = {},
): Promise<RawReply> {
  const query = `?offset=${String(offset)}${more.replace ? "&replace=1" : ""}`;
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  return rawRequest({
    port,
    method: "POST",
    path: `${uploadPath(projectId, uploadId)}/chunks${query}`,
    headers: {
      cookie: who.cookie,
      "content-type": "application/octet-stream",
      ...(more.withLength === false ? {} : { "content-length": String(total) }),
    },
    chunks,
    ...(more.abortAfterChunks === undefined ? {} : { abortAfterChunks: more.abortAfterChunks }),
    ...(more.chunkDelayMs === undefined ? {} : { chunkDelayMs: more.chunkDelayMs }),
  });
}

/**
 * 只发请求头、正文一个字节不发，等回应至多 waitMs 毫秒（规格 PD-18 的快门：带长度的超限要在请求体发出之前就回 413）。
 * 回 status（没等到是 undefined）、收到的全文、从连接到收齐用了几毫秒。连接随手关掉。
 */
export function headOnly(
  port: number,
  path: string,
  headers: Record<string, string>,
  waitMs: number,
): Promise<{ status: number | undefined; text: string; ms: number | undefined }> {
  return new Promise((resolve) => {
    const started = performance.now();
    const parts: Buffer[] = [];
    let done = false;
    const socket = connect({ host: "127.0.0.1", port });
    function finish(): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const text = Buffer.concat(parts).toString("utf8");
      const status = /^HTTP\/1\.1 (\d{3})/.exec(text);
      socket.destroy();
      resolve({
        status: status === null ? undefined : Number(status[1]),
        text,
        ms: performance.now() - started,
      });
    }
    const timer = setTimeout(finish, waitMs);
    socket.on("connect", () => {
      const lines = [
        `POST ${path} HTTP/1.1`,
        "Host: 127.0.0.1",
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    socket.on("data", (part: Buffer) => {
      parts.push(part);
      const text = Buffer.concat(parts).toString("utf8");
      const end = text.indexOf("\r\n\r\n");
      const length = Number(/content-length:\s*(\d+)/i.exec(text)?.[1] ?? NaN);
      // 回应头和正文都到了才算（正文按 Content-Length 数），或者对方把连接关了。
      if (end >= 0 && text.length - end - 4 >= length) finish();
    });
    socket.on("end", finish);
    socket.on("error", finish);
  });
}
