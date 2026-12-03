import type { DatabaseHandle, Db } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listenOnLoopback, type Listener } from "./testing/git-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { clearProjectDocs, listDir, readDocFile, uploadRows } from "./testing/project-docs-data.ts";
import { headOnly, rawChunk, uploadIdOf } from "./testing/project-docs-routes.ts";
import {
  DOCS,
  stageProjectDocs,
  uploadPath,
  type ProjectDocsStage,
} from "./testing/project-docs-stage.ts";
import { clearProjects } from "./testing/projects.ts";

/**
 * 分片上传的三道保险各有用例够得着（规格 PD-18 的快门、PD-19 的互斥；2026-12-03 独立审查 D-02：这三处改坏了原先没人知道），
 * 外加被拒的那一片不建目录（审查的观察（a），规格 PD-06）。都要真监听的服务（原始 HTTP）：app.request() 把请求体一口气交齐，
 * 造不出「写到一半」「只发头不发正文」。上限设 1 KiB。第三道保险（收场那句自带的 status 条件）在 project-docs-transactions。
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** headOnly 收到的是整份回应（状态行、头、正文）：只取正文。 */
const payload = (text: string): string => text.slice(text.indexOf("\r\n\r\n") + 4);
const body = (text: string | undefined): { size?: number; error?: { code: string } } =>
  JSON.parse(text ?? "{}") as { size?: number; error?: { code: string } };

describe("一条记录一次只收一片（规格 PD-19）", () => {
  it("慢的那一片写到一半，另一片接着它已写的偏移进来：要等它落定，再按最终的长度拒；去掉互斥的话两片都会写成", async () => {
    const { alice } = small;
    const projectId = await alice.newProject("guard-mutex");
    const uploadId = uploadIdOf(await alice.begin(projectId, "race.bin", 4096));
    // 慢的那一片从 0 写两块各 200 字节，中间停 300 毫秒（不带长度：带了长度它自己就超了）。
    const slow = rawChunk(
      listener.port,
      alice,
      projectId,
      uploadId,
      0,
      [T(200, 0x33), T(200, 0x33)],
      { withLength: false, chunkDelayMs: 300 },
    );
    // 120 毫秒后另一片从 200 进来：此刻慢的那一片已经写了 200 字节、还没写完。
    await sleep(120);
    const follower = await rawChunk(listener.port, alice, projectId, uploadId, 200, [T(100, 0x44)]);
    const slowReply = await slow;
    expect([slowReply.status, follower.status]).toEqual([200, 409]);
    expect(body(slowReply.text).size).toBe(400);
    expect(body(follower.text).error?.code).toBe("project_docs_offset_mismatch");
    const disk = await readDocFile(small.root, projectId, "race.bin");
    expect(disk).toHaveLength(400);
    expect(new Set(disk).size).toBe(1);
    expect((await uploadRows(db())).find((row) => row.id === uploadId)).toMatchObject({
      status: "uploading",
      received_bytes: 400,
    });
  });
});

describe("带 Content-Length 的快门（规格 PD-18）", () => {
  it("只发请求头、正文一个字节不发：413 不等请求体就回来（2 秒内）；盘上、探测、记录都没动", async () => {
    const { alice } = small;
    const projectId = await alice.newProject("guard-shutter");
    const uploadId = uploadIdOf(await alice.begin(projectId, "shutter.bin", 2000));
    const reply = await headOnly(
      listener.port,
      `${uploadPath(projectId, uploadId)}/chunks?offset=0`,
      {
        cookie: alice.cookie,
        "content-type": "application/octet-stream",
        "content-length": "2000",
      },
      3000,
    );
    // 去掉快门的话，回应要等请求体发完才有：正文永远不发，3 秒也等不到（下面第一句就红）。
    expect(reply.status, `3 秒内没等到回应：${reply.text}`).toBe(413);
    expect(reply.ms).toBeLessThan(2000);
    expect(JSON.parse(payload(reply.text)).error.code).toBe("project_docs_too_large");
    expect((await alice.probe(projectId, "shutter.bin")).body).toEqual({ size: 0 });
    expect(await uploadRows(db())).toMatchObject([
      { id: uploadId, status: "uploading", received_bytes: 0 },
    ]);
    expect(await listDir(small.root)).not.toContain(projectId);
  });
});

describe("被拒的那一片不建目录也不建文件（规格 PD-06、PD-18；审查的观察（a））", () => {
  it("带长度就超的 413、偏移不符的 409、不带长度写到一半超限的 413：工程目录都不在；别人先建好的空文件夹不收走；成的那一片照旧建出来", async () => {
    const { alice } = small;
    const projectId = await alice.newProject("guard-reject-dirs");
    const uploadId = uploadIdOf(await alice.begin(projectId, "一/二/三/x.bin", 3000));
    const tooBig = await rawChunk(listener.port, alice, projectId, uploadId, 0, [T(2000)]);
    expect(tooBig.status).toBe(413);
    expect(await listDir(small.root)).not.toContain(projectId);
    // 盘上没有这个文件，却从 5 接着传：409；原先这一步会留下三层目录和一个 0 字节的文件
    const misplaced = await rawChunk(listener.port, alice, projectId, uploadId, 5, [T(3)]);
    expect(misplaced.status).toBe(409);
    expect(await listDir(small.root)).not.toContain(projectId);
    // 不带长度的那一片写了一截才发现超限：截回、删掉刚建的文件、收走刚建的目录
    const streamed = await rawChunk(
      listener.port,
      alice,
      projectId,
      uploadId,
      0,
      [T(600), T(425)],
      { withLength: false, chunkDelayMs: 10 },
    );
    expect(streamed.status).toBe(413);
    expect(await listDir(small.root)).not.toContain(projectId);
    expect(await uploadRows(db())).toMatchObject([
      { id: uploadId, status: "uploading", received_bytes: 0 },
    ]);
    // 别人先建好的空文件夹不在「这一次建出来的」名单里：被拒的一片不收走它
    for (const path of ["用户", "用户/空"]) {
      const made = await alice.request(DOCS(projectId).directories, {
        method: "POST",
        body: { path },
      });
      expect(made.status, path).toBe(201);
    }
    const inside = uploadIdOf(await alice.begin(projectId, "用户/空/新/x.bin", 3000));
    expect((await rawChunk(listener.port, alice, projectId, inside, 0, [T(2000)])).status).toBe(
      413,
    );
    expect(await listDir(join(small.dirOf(projectId), "用户"))).toEqual(["空"]);
    // 成的那一片照旧：三层目录一并建出来
    const ok = await rawChunk(listener.port, alice, projectId, uploadId, 0, [T(8)]);
    expect(ok.status).toBe(200);
    expect(await listDir(small.dirOf(projectId))).toEqual(["一", "用户"].sort());
    expect(await listDir(join(small.dirOf(projectId), "一", "二", "三"))).toEqual(["x.bin"]);
  });
});
