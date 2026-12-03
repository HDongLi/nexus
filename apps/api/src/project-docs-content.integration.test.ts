import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import { clearProjects } from "./testing/projects.ts";
import { listenOnLoopback, type Listener } from "./testing/git-stage.ts";
import { rawRequest } from "./testing/raw-http.ts";
import { clearProjectDocs, putFile, readDocFile } from "./testing/project-docs-data.ts";
import {
  DOCS,
  MIB,
  stageProjectDocs,
  type ProjectDocsStage,
} from "./testing/project-docs-stage.ts";

/**
 * 下载、读写文本、搜索、目录条目上限（规格 PD-33 到 PD-36、PD-38；设计 10「浏览、搜索、读写文本、下载」，2026-12-03 T-0091）。
 * 「客户端在文件读完前收到第一块」要真监听的服务：app.request() 等正文收齐才回、拿不到「第一块什么时候到」。
 */

let database: DatabaseHandle;
let stage: ProjectDocsStage;
let kib: ProjectDocsStage;
let three: ProjectDocsStage;
let listener: Listener;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageProjectDocs(database.db);
  kib = await stageProjectDocs(database.db, {
    projectDocs: { tuning: { textMaxBytes: 1024 } },
    troupe: stage,
  });
  three = await stageProjectDocs(database.db, {
    projectDocs: { tuning: { entryLimit: 3 } },
    troupe: stage,
  });
  listener = await listenOnLoopback(stage.app.app);
}, 60_000);

afterAll(async () => {
  await listener.close();
  await three.close();
  await kib.close();
  await stage.close();
  await database.close();
});

beforeEach(async () => {
  await clearProjectDocs(database.db);
  await clearProjects(database.db);
});

const encoder = new TextEncoder();
const all = (size: number): Uint8Array => new Uint8Array(size).fill(0x61);

async function rawDownload(
  who: ProjectDocsStage["alice"],
  projectId: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<ReturnType<typeof rawRequest>> {
  return rawRequest({
    port: listener.port,
    method: "GET",
    path: `${DOCS(projectId).download}?path=${encodeURIComponent(path)}`,
    headers: { cookie: who.cookie, ...headers },
    timeoutMs: 30_000,
  });
}

describe("下载（规格 PD-33）", () => {
  it("中文名的文件：filename 和 filename* 都在、解出来是原名；Content-Type 按文件名猜；字节数与盘上相同", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("content-download");
    await putFile(stage.root, projectId, "资料包/报.pdf", all(1234));
    const reply = await rawDownload(alice, projectId, "资料包/报.pdf");
    expect(reply.status).toBe(200);
    const disposition = reply.headers.get("content-disposition") ?? "";
    expect(disposition).toBe(`attachment; filename=".pdf"; filename*=UTF-8''%E6%8A%A5.pdf`);
    expect(decodeURIComponent(/filename\*=UTF-8''([^;]*)/.exec(disposition)?.[1] ?? "")).toBe(
      "报.pdf",
    );
    expect(reply.headers.get("content-type")).toBe("application/pdf");
    expect(reply.headers.get("content-length")).toBe("1234");
    expect(reply.headers.get("accept-ranges")).toBeNull();
    expect(reply.text).toHaveLength(1234);
    expect(reply.text).toEqual(
      (await readDocFile(stage.root, projectId, "资料包/报.pdf")).toString("utf8"),
    );
    // 头里没有盘上的位置
    expect(JSON.stringify([...reply.headers])).not.toContain(stage.root);
  });

  it("写了 3 MiB：客户端在文件读完前收到第一块，字节数与盘上相同；带 Range 回 200 整份", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("content-download-big");
    const bytes = all(3 * MIB);
    await putFile(stage.root, projectId, "big.bin", bytes);
    const reply = await rawDownload(alice, projectId, "big.bin");
    expect(reply.status).toBe(200);
    expect(reply.firstChunkAt).toBeDefined();
    expect(reply.endedAt).toBeDefined();
    expect(reply.firstChunkAt ?? 0).toBeLessThan(reply.endedAt ?? 0);
    expect(reply.headers.get("content-length")).toBe(String(3 * MIB));
    expect(reply.text).toHaveLength(3 * MIB);
    const ranged = await rawDownload(alice, projectId, "big.bin", { range: "bytes=0-9" });
    expect(ranged.status).toBe(200);
    expect(ranged.text).toHaveLength(3 * MIB);
  });

  it("文件夹 400；不存在 404；经 app.request 下载也是整份字节", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("content-download-miss");
    await putFile(stage.root, projectId, "a/b.txt", "hi");
    const folder = await alice.request(`${DOCS(projectId).download}?path=a`);
    expect(folder.status).toBe(400);
    expect(folder.error?.code).toBe("project_docs_path_invalid");
    const missing = await alice.request(`${DOCS(projectId).download}?path=nope.txt`);
    expect(missing.status).toBe(404);
    const file = await alice.request(`${DOCS(projectId).download}?path=a%2Fb.txt`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toBe(
      `attachment; filename="b.txt"; filename*=UTF-8''b.txt`,
    );
    expect(file.body).toBe("hi");
  });
});

describe("读文本、写文本（规格 PD-34、PD-35；上限设 1 KiB）", () => {
  it("1 KiB 的文本回正文、\\r\\n 原样；2 KiB 的 413；0 到 255 全字节的 422；文件夹 400", async () => {
    const { alice } = kib;
    const projectId = await alice.newProject("content-read");
    const base = DOCS(projectId);
    // a、回车、换行加 510 个 é（UTF-8 两个字节）：3 + 1020 = 1023 字节，压着 1 KiB 的线
    const fits = `a\r\n${"é".repeat(510)}`;
    expect(encoder.encode(fits).byteLength).toBe(1023);
    await putFile(kib.root, projectId, "ok.txt", fits);
    const ok = await alice.request(`${base.content}?path=ok.txt`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ path: "ok.txt", content: fits });
    await putFile(kib.root, projectId, "big.txt", "x".repeat(2048));
    const big = await alice.request(`${base.content}?path=big.txt`);
    expect(big.status).toBe(413);
    expect(big.error?.code).toBe("project_docs_too_large");
    expect(big.error?.message).toContain("1024");
    const binary = Uint8Array.from({ length: 256 }, (_unused, index) => index);
    await putFile(kib.root, projectId, "all.bin", binary);
    const notText = await alice.request(`${base.content}?path=all.bin`);
    expect(notText.status).toBe(422);
    expect(notText.error?.code).toBe("project_docs_not_text");
    // 只含 0 到 127 的按规格就是文本，不加「含 NUL 就算二进制」的启发式
    await putFile(
      kib.root,
      projectId,
      "ascii.bin",
      Uint8Array.from({ length: 128 }, (_unused, index) => index),
    );
    expect((await alice.request(`${base.content}?path=ascii.bin`)).status).toBe(200);
    await putFile(kib.root, projectId, "文件夹/keep.txt", "k");
    const folder = await alice.request(`${base.content}?path=${encodeURIComponent("文件夹")}`);
    expect(folder.status).toBe(400);
    expect(folder.error?.code).toBe("project_docs_path_invalid");
  });

  it("带 BOM 的读回带 BOM、写回盘上仍是 BOM 开头；写 v2 后读回 v2；不存在的 404；超上限 413 且内容不变", async () => {
    const { alice } = kib;
    const projectId = await alice.newProject("content-write");
    const base = DOCS(projectId);
    const BOM = "﻿";
    const bom = `${BOM}列一,列二\r\n1,2\r\n`;
    await putFile(kib.root, projectId, "表.csv", encoder.encode(bom));
    const read = await alice.request(`${base.content}?path=${encodeURIComponent("表.csv")}`);
    expect(read.body).toEqual({ path: "表.csv", content: bom });
    const rewritten = await alice.request(base.content, {
      method: "PUT",
      body: { path: "表.csv", content: `${bom}3,4\r\n` },
    });
    expect(rewritten.status).toBe(200);
    expect((rewritten.body as { entry: { size: number; mimeType: string } }).entry).toMatchObject({
      size: encoder.encode(`${bom}3,4\r\n`).byteLength,
      mimeType: "text/csv",
    });
    expect(await readDocFile(kib.root, projectId, "表.csv")).toEqual(
      Buffer.from(encoder.encode(`${bom}3,4\r\n`)),
    );
    const disk = await readDocFile(kib.root, projectId, "表.csv");
    expect([...disk.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    await putFile(kib.root, projectId, "v.txt", "v1");
    const written = await alice.request(base.content, {
      method: "PUT",
      body: { path: "v.txt", content: "v2" },
    });
    expect(written.status).toBe(200);
    expect((written.body as { entry: { size: number } }).entry.size).toBe(2);
    expect(await (await alice.request(`${base.content}?path=v.txt`)).body).toEqual({
      path: "v.txt",
      content: "v2",
    });
    expect(
      (
        await alice.request(base.content, {
          method: "PUT",
          body: { path: "没有.txt", content: "x" },
        })
      ).status,
    ).toBe(404);
    const tooBig = await alice.request(base.content, {
      method: "PUT",
      body: { path: "v.txt", content: "y".repeat(1025) },
    });
    expect(tooBig.status).toBe(413);
    expect(tooBig.error?.code).toBe("project_docs_too_large");
    expect((await readDocFile(kib.root, projectId, "v.txt")).toString()).toBe("v2");
    // 中文按 UTF-8 的字节数算：342 个「汉」是 1026 字节，超；341 个是 1023 字节，收
    const cjk = await alice.request(base.content, {
      method: "PUT",
      body: { path: "v.txt", content: "汉".repeat(342) },
    });
    expect(cjk.status).toBe(413);
    expect(
      (
        await alice.request(base.content, {
          method: "PUT",
          body: { path: "v.txt", content: "汉".repeat(341) },
        })
      ).status,
    ).toBe(200);
  });
});

describe("搜索（规格 PD-36）", () => {
  it("放 孤.txt、孤儿/、别的.txt：搜「孤」回前两个；q= 空；大写小写都搜得到", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("content-search");
    const base = DOCS(projectId);
    await putFile(stage.root, projectId, "孤.txt", "1");
    await putFile(stage.root, projectId, "孤儿/子/深处.txt", "2");
    await putFile(stage.root, projectId, "别的.txt", "3");
    await putFile(stage.root, projectId, "Report.PDF", "4");
    const found = await alice.request(`${base.search}?q=${encodeURIComponent("孤")}`);
    expect(found.status).toBe(200);
    expect(found.body).toMatchObject({ truncated: false });
    expect(
      (found.body as { entries: Array<{ path: string; hasChildren: boolean }> }).entries,
    ).toEqual([
      expect.objectContaining({ path: "孤儿", kind: "directory", hasChildren: true }),
      expect.objectContaining({ path: "孤.txt", kind: "file", size: 1 }),
    ]);
    // 深处的也算：搜「深处」找得到第三层
    expect(
      (await alice.request(`${base.search}?q=${encodeURIComponent("深处")}`)).body,
    ).toMatchObject({ entries: [{ path: "孤儿/子/深处.txt" }] });
    expect(await (await alice.request(`${base.search}?q=`)).body).toEqual({
      entries: [],
      truncated: false,
    });
    expect((await alice.request(`${base.search}?q=report`)).body).toMatchObject({
      entries: [{ path: "Report.PDF", mimeType: "application/pdf" }],
    });
    expect((await alice.request(`${base.search}?q=PDF`)).body).toMatchObject({
      entries: [{ path: "Report.PDF" }],
    });
    expect(await (await alice.request(`${base.search}`)).status).toBe(400);
    // 工程目录还没建：回空
    const fresh = await alice.newProject("content-search-fresh");
    expect(await (await alice.request(`${DOCS(fresh).search}?q=x`)).body).toEqual({
      entries: [],
      truncated: false,
    });
  });

  it("205 个名字带同一个词的文件：回 200 条、truncated 真", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("content-search-many");
    await putFile(stage.root, projectId, "needle-000.txt", "x");
    for (let index = 1; index < 205; index++)
      await putFile(stage.root, projectId, `needle-${String(index).padStart(3, "0")}.txt`, "x");
    const found = await alice.request(`${DOCS(projectId).search}?q=needle`);
    expect(found.status).toBe(200);
    const body = found.body as { entries: unknown[]; truncated: boolean };
    expect(body.entries).toHaveLength(200);
    expect(body.truncated).toBe(true);
  });
});

describe("目录条目上限（规格 PD-38；上限设 3）", () => {
  it("放 4 个文件：回 3 个、truncated 真，回的是最前面的 3 个", async () => {
    const { alice } = three;
    const projectId = await alice.newProject("content-limit");
    for (const name of ["d.txt", "b.txt", "c.txt", "a.txt"])
      await putFile(three.root, projectId, name, name);
    const listed = await alice.request(DOCS(projectId).entries);
    expect(listed.body).toMatchObject({ truncated: true });
    expect(
      (listed.body as { entries: Array<{ path: string }> }).entries.map((entry) => entry.path),
    ).toEqual(["a.txt", "b.txt", "c.txt"]);
  });
});
