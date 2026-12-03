import type { DatabaseHandle, Db } from "@nexus/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import { listenOnLoopback, type Listener } from "./testing/git-stage.ts";
import { clearProjects } from "./testing/projects.ts";
import { codeOf } from "./testing/raw-http.ts";
import { clearProjectDocs, putFile, readDocFile, uploadRows } from "./testing/project-docs-data.ts";
import { rawChunk, untilTrue, uploadIdOf } from "./testing/project-docs-routes.ts";
import { stageProjectDocs, type ProjectDocsStage } from "./testing/project-docs-stage.ts";

/**
 * 一片的大小上限、一条记录一次只收一片、发一半断开（规格 PD-18、PD-19、PD-22；设计 10「一片怎么落盘」，2026-12-03 T-0091）。
 * 这几条要真监听的服务：app.request() 造不出「带长度就超」和「不带长度的慢发」，也造不出「发一半掐断连接」。
 * 上限设 1 KiB 的那几条用另一个现场。
 */

let database: DatabaseHandle;
let stage: ProjectDocsStage;
let small: ProjectDocsStage;
let listener: Listener;
const db = (): Db => database.db;
const T = (bytes: number, fill = 0x61): Uint8Array => new Uint8Array(bytes).fill(fill);

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageProjectDocs(database.db);
  small = await stageProjectDocs(database.db, {
    projectDocs: { tuning: { chunkMaxBytes: 1024 } },
    troupe: stage,
  });
  listener = await listenOnLoopback(small.app.app);
}, 60_000);

afterAll(async () => {
  await listener.close();
  await small.close();
  await stage.close();
  await database.close();
});

beforeEach(async () => {
  await clearProjectDocs(database.db);
  await clearProjects(database.db);
});

/** 追加一片：带缺省的 Content-Length。 */
const chunk = (
  who: ProjectDocsStage["alice"],
  projectId: string,
  uploadId: string,
  offset: number,
  chunks: Uint8Array[],
  more: Parameters<typeof rawChunk>[6] = {},
) => rawChunk(listener.port, who, projectId, uploadId, offset, chunks, more);

describe("一片的大小上限、一条记录一次只收一片（规格 PD-18、PD-19；上限设 1 KiB，原始 HTTP）", () => {
  it("带 Content-Length: 1025 的 413，盘上一个字节不多、探测仍是原值；8 字节的一片成功", async () => {
    const { alice } = small;
    const projectId = await alice.newProject("docs-limit-length");
    await putFile(small.root, projectId, "old.bin", "abc");
    const begun = await alice.begin(projectId, "new.bin", 2000);
    const uploadId = uploadIdOf(begun);
    const tooBig = await chunk(alice, projectId, uploadId, 0, [T(1025)]);
    expect(tooBig.status).toBe(413);
    expect(codeOf(tooBig).code).toBe("project_docs_too_large");
    expect(codeOf(tooBig).message).toContain("1024");
    expect((await alice.probe(projectId, "new.bin")).body).toEqual({ size: 0 });
    expect(
      await readDocFile(small.root, projectId, "new.bin").catch(() => undefined),
    ).toBeUndefined();
    const ok = await chunk(alice, projectId, uploadId, 0, [T(8)]);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.text ?? "")).toEqual({ size: 8 });
    // 带长度的超限对已在盘上的文件也不动
    const old = uploadIdOf(await alice.begin(projectId, "old.bin", 3, true));
    const rejected = await chunk(alice, projectId, old, 3, [T(1025)]);
    expect(rejected.status).toBe(413);
    expect(await readDocFile(small.root, projectId, "old.bin")).toEqual(Buffer.from("abc"));
  });

  it("不带长度的 1025 字节（慢发）：413，文件截回原长；新文件被删掉，盘上回到打开之前的样子", async () => {
    const { alice } = small;
    const projectId = await alice.newProject("docs-limit-stream");
    await putFile(small.root, projectId, "keep.bin", "abc");
    const begun = await alice.begin(projectId, "keep.bin", 3000, true);
    const uploadId = uploadIdOf(begun);
    const streamed = await chunk(alice, projectId, uploadId, 0, [T(600), T(425)], {
      withLength: false,
      replace: true,
      chunkDelayMs: 30,
    });
    expect(streamed.status).toBe(413);
    expect(JSON.parse(streamed.text ?? "").error.code).toBe("project_docs_too_large");
    // 覆盖的第一片已经把旧文件截成 0，超限之后截回的是「这一片开头时的长度」0 字节
    expect(await readDocFile(small.root, projectId, "keep.bin")).toEqual(Buffer.from(""));
    const fresh = uploadIdOf(await alice.begin(projectId, "fresh.bin", 3000));
    const freshReply = await chunk(alice, projectId, fresh, 0, [T(600), T(425)], {
      withLength: false,
      chunkDelayMs: 30,
    });
    expect(freshReply.status).toBe(413);
    expect(
      await readDocFile(small.root, projectId, "fresh.bin").catch(() => undefined),
    ).toBeUndefined();
    expect((await alice.probe(projectId, "fresh.bin")).body).toEqual({ size: 0 });
  });

  it("不带长度的 1024 字节恰好到上限：200；1025 就 413（不看 Content-Length，按落盘的字节数算）", async () => {
    const { alice } = small;
    const projectId = await alice.newProject("docs-limit-edge");
    const uploadId = uploadIdOf(await alice.begin(projectId, "edge.bin", 4096));
    const exact = await chunk(alice, projectId, uploadId, 0, [T(512), T(512)], {
      withLength: false,
      chunkDelayMs: 10,
    });
    expect(exact.status).toBe(200);
    expect(JSON.parse(exact.text ?? "")).toEqual({ size: 1024 });
    const next = uploadIdOf(await alice.begin(projectId, "over.bin", 4096));
    const over = await chunk(alice, projectId, next, 0, [T(512), T(512), T(1)], {
      withLength: false,
      chunkDelayMs: 10,
    });
    expect(over.status).toBe(413);
    expect(
      await readDocFile(small.root, projectId, "over.bin").catch(() => undefined),
    ).toBeUndefined();
    // 下一片从 1024 接着写：上限管的是一片，不是整个文件
    const second = await chunk(alice, projectId, uploadId, 1024, [T(1024)]);
    expect(second.status).toBe(200);
    expect(await readDocFile(small.root, projectId, "edge.bin")).toHaveLength(2048);
  });

  it("并发两片同偏移各 1 KiB：一个 200 一个 409，盘上恰多 1024 字节，内容不交错", async () => {
    const { alice } = small;
    const projectId = await alice.newProject("docs-concurrent");
    const begun = await alice.begin(projectId, "race.bin", 4096);
    const uploadId = uploadIdOf(begun);
    const [one, two] = await Promise.all([
      chunk(alice, projectId, uploadId, 0, [T(1024, 0x11)]),
      chunk(alice, projectId, uploadId, 0, [T(1024, 0x22)]),
    ]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    const disk = await readDocFile(small.root, projectId, "race.bin");
    expect(disk).toHaveLength(1024);
    const fills = new Set(disk);
    expect(fills.size).toBe(1);
    expect((await uploadRows(db())).find((row) => row.id === uploadId)).toMatchObject({
      received_bytes: 1024,
      status: "uploading",
    });
  });

  it("慢发的一片写到一半时另一片同偏移进来：后到的等前一片写完再按盘上的长度拒（一个 200 一个 409，字节不交错）", async () => {
    const { alice } = small;
    const projectId = await alice.newProject("docs-serial");
    const uploadId = uploadIdOf(await alice.begin(projectId, "serial.bin", 4096));
    // 慢的那一片先发、先拿到这条记录的锁（两块之间停 80 毫秒）；40 毫秒后另一片同偏移进来，排在它后面。
    const slow = chunk(alice, projectId, uploadId, 0, [T(200, 0x33), T(200, 0x33)], {
      withLength: false,
      chunkDelayMs: 80,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const impatient = await chunk(alice, projectId, uploadId, 0, [T(100, 0x44)]);
    expect([(await slow).status, impatient.status]).toEqual([200, 409]);
    const disk = await readDocFile(small.root, projectId, "serial.bin");
    expect(disk).toHaveLength(400);
    expect(new Set(disk).size).toBe(1);
    expect(disk[0]).toBe(0x33);
  });

  it("发一半断开：落了多少记多少，记录还是上传中；重新开传从那里接着传（规格 PD-22）", async () => {
    const { alice } = small;
    const projectId = await alice.newProject("docs-abort");
    const uploadId = uploadIdOf(await alice.begin(projectId, "half.bin", 3072));
    // 分块传输（不带长度）：带了长度的话总长超不超得出上限一眼就看得出来，走不到「发一半」。
    const cut = await chunk(alice, projectId, uploadId, 0, [T(512), T(512), T(512)], {
      withLength: false,
      abortAfterChunks: 2,
      chunkDelayMs: 40,
    });
    expect(cut.error).toBeDefined();
    await untilTrue(
      async () => (await uploadRows(db())).find((r) => r.id === uploadId)?.received_bytes === 1024,
    );
    expect((await uploadRows(db())).find((r) => r.id === uploadId)).toMatchObject({
      received_bytes: 1024,
      status: "uploading",
    });
    const resumed = await alice.begin(projectId, "half.bin", 3072);
    expect(resumed.body).toMatchObject({ conflict: false, offset: 1024, upload: { id: uploadId } });
    await alice.chunk(projectId, uploadId, 1024, T(1024));
    await alice.chunk(projectId, uploadId, 2048, T(1024));
    expect((await alice.finish(projectId, uploadId)).status).toBe(200);
    expect((await readDocFile(small.root, projectId, "half.bin")).length).toBe(3072);
  });
});
