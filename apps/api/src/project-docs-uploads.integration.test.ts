import type { DatabaseHandle, Db } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import {
  clearProjectDocs,
  listDir,
  putFile,
  readDocFile,
  uploadRows,
} from "./testing/project-docs-data.ts";
import { uploadIdOf } from "./testing/project-docs-routes.ts";
import { DOCS, stageProjectDocs, type ProjectDocsStage } from "./testing/project-docs-stage.ts";
import { clearProjects, pgDetail } from "./testing/projects.ts";

/**
 * 分片上传的全过程（规格 PD-06、PD-11 到 PD-17、PD-20 到 PD-23；设计 10「分片上传」「一片怎么落盘」，2026-12-03 T-0091）。
 * 要真监听的服务的那几条（带长度就超的一个字节不读、不带长度的超限截回、并发两片同偏移、发一半断开）在 project-docs-chunks。
 */

let database: DatabaseHandle;
let stage: ProjectDocsStage;
const db = (): Db => database.db;
const T = (bytes: number, fill = 0x61): Uint8Array => new Uint8Array(bytes).fill(fill);

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageProjectDocs(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

beforeEach(async () => {
  await clearProjectDocs(database.db);
  await clearProjects(database.db);
});

describe("文档根第一次往里写时才建（规格 PD-06）", () => {
  it("新建工程后总目录下没有它的目录；探测、列目录、给出位置之后仍没有；传一片后恰多出 <编号> 一个目录", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-root");
    const before = await listDir(stage.root);
    expect(before).not.toContain(projectId);
    expect((await alice.probe(projectId, "a/b.bin")).status).toBe(200);
    expect((await alice.request(DOCS(projectId).entries)).status).toBe(404);
    expect((await alice.request(DOCS(projectId).location)).status).toBe(200);
    expect(await (await alice.request(`${DOCS(projectId).search}?q=`)).body).toEqual({
      entries: [],
      truncated: false,
    });
    expect(await listDir(stage.root)).toEqual(before);
    const begun = await alice.begin(projectId, "a/b.bin", 3);
    expect(await listDir(stage.root)).toEqual(before);
    const appended = await alice.chunk(projectId, uploadIdOf(begun), 0, T(3));
    expect(appended.status).toBe(200);
    expect(await listDir(stage.root)).toEqual([...before, projectId].sort());
    expect(await readDocFile(stage.root, projectId, "a/b.bin")).toEqual(Buffer.from(T(3)));
  });
});

describe("上传记录、探测、开传（规格 PD-11 到 PD-15）", () => {
  it("开传后读表一行，列逐个对上：工程、路径、申报长度、创建人、上传中、已收 0、收场时刻空", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-record");
    const begun = await alice.begin(projectId, "资料包/报.pdf", 12345);
    expect(begun.status).toBe(201);
    expect(begun.body).toMatchObject({
      offset: 0,
      upload: {
        projectId,
        path: "资料包/报.pdf",
        declaredBytes: 12345,
        receivedBytes: 0,
        status: "uploading",
        createdById: alice.id,
        reason: "",
        finishedAt: null,
      },
    });
    const rows = await uploadRows(db());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      project_id: projectId,
      path: "资料包/报.pdf",
      declared_bytes: 12345,
      received_bytes: 0,
      status: "uploading",
      reason: "",
      created_by_id: alice.id,
      finished_at: null,
    });
    expect(Object.keys(begun.body as object).sort()).toEqual(["offset", "upload"]);
    expect(Object.keys((begun.body as { upload: object }).upload).sort()).toEqual([
      "createdAt",
      "createdById",
      "declaredBytes",
      "finishedAt",
      "id",
      "path",
      "projectId",
      "reason",
      "receivedBytes",
      "status",
    ]);
  });

  it("探测：没传过的路径回 0、总目录没多出东西；传了一半的回盘上字节数；路径上是文件夹 400", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-probe");
    const fresh = await alice.probe(projectId, "没有/传过.bin");
    expect(fresh.status).toBe(200);
    expect(fresh.body).toEqual({ size: 0 });
    expect(await listDir(stage.root)).not.toContain(projectId);
    const begun = await alice.begin(projectId, "半截.bin", 100);
    await alice.chunk(projectId, uploadIdOf(begun), 0, T(30));
    expect((await alice.probe(projectId, "半截.bin")).body).toEqual({ size: 30 });
    await putFile(stage.root, projectId, "文件夹/里面.txt", "x");
    const folder = await alice.probe(projectId, "文件夹");
    expect(folder.status).toBe(400);
    expect(folder.error?.code).toBe("project_docs_path_invalid");
  });

  it("同一路径上原有一条上传中的旧记录：它成了已取消、原因含「取代」；上传中的恰一条", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-supersede");
    const first = uploadIdOf(await alice.begin(projectId, "a.bin", 10));
    const second = await alice.begin(projectId, "a.bin", 10, true);
    expect(second.status).toBe(201);
    const rows = await uploadRows(db());
    expect(rows.filter((row) => row.status === "uploading")).toHaveLength(1);
    expect(rows.find((row) => row.id === first)).toMatchObject({
      status: "canceled",
      reason: "被新上传取代",
    });
    expect(rows.find((row) => row.id === first)?.finished_at).not.toBeNull();
    expect(rows.find((row) => row.id === uploadIdOf(second))?.status).toBe("uploading");
  });

  it("开传的五种情形：同尺寸上传中续传、同尺寸失败且盘上小于申报续传、完整的旧文件冲突、记录已完成冲突、记录已清扫冲突", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-begin-five");
    // a 同尺寸、记录上传中：续传，offset 等于盘上字节，编号相同
    const a = uploadIdOf(await alice.begin(projectId, "a.bin", 10));
    await alice.chunk(projectId, a, 0, T(4));
    const aAgain = await alice.begin(projectId, "a.bin", 10);
    expect(aAgain.status).toBe(200);
    expect(aAgain.body).toMatchObject({ upload: { id: a }, conflict: false, size: 4, offset: 4 });
    // b 同尺寸、记录失败且盘上小于申报：续传（记录改回上传中、原因清掉）
    const b = uploadIdOf(await alice.begin(projectId, "b.bin", 10));
    await alice.chunk(projectId, b, 0, T(4));
    expect((await alice.fail(projectId, b, "网络断了")).status).toBe(200);
    expect((await uploadRows(db())).find((row) => row.id === b)).toMatchObject({
      status: "failed",
      reason: "网络断了",
    });
    const bAgain = await alice.begin(projectId, "b.bin", 10);
    expect(bAgain.status).toBe(200);
    expect(bAgain.body).toMatchObject({
      upload: { id: b, status: "uploading", reason: "" },
      conflict: false,
      offset: 4,
    });
    // c 盘上是完整的旧文件、没有记录：冲突，盘上字节不变
    await putFile(stage.root, projectId, "c.bin", "old-content!");
    const c = await alice.begin(projectId, "c.bin", 12);
    expect(c.status).toBe(200);
    expect(c.body).toEqual({ upload: null, conflict: true, size: 12 });
    expect(await readDocFile(stage.root, projectId, "c.bin")).toEqual(Buffer.from("old-content!"));
    // d 记录已完成：冲突
    const d = uploadIdOf(await alice.begin(projectId, "d.bin", 3));
    await alice.chunk(projectId, d, 0, T(3));
    expect((await alice.finish(projectId, d)).status).toBe(200);
    const dAgain = await alice.begin(projectId, "d.bin", 3);
    expect(dAgain.body).toMatchObject({ upload: null, conflict: true, size: 3 });
    // e 记录已清扫：冲突（把那条记录直接删掉，仿清扫）
    await db().execute(sql`delete from project_docs_uploads where id = ${d}::uuid`);
    const dSwept = await alice.begin(projectId, "d.bin", 3);
    expect(dSwept.body).toMatchObject({ upload: null, conflict: true, size: 3 });
    expect(await readDocFile(stage.root, projectId, "d.bin")).toEqual(Buffer.from(T(3)));
    // 冲突和续传都不多开记录：最后表里只有 a、b 两条（d 那条是测试自己删的）
    expect((await uploadRows(db())).filter((row) => row.path === "c.bin")).toHaveLength(0);
    expect(await uploadRows(db())).toHaveLength(2);
  });

  it("盘上是空的或带了覆盖旗就是新建：offset 0；盘上的旧文件此刻不动", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-begin-new");
    await putFile(stage.root, projectId, "x.bin", "123456789");
    const overwrite = await alice.begin(projectId, "x.bin", 5, true);
    expect(overwrite.status).toBe(201);
    expect(overwrite.body).toMatchObject({
      offset: 0,
      upload: { status: "uploading", declaredBytes: 5 },
    });
    expect(await readDocFile(stage.root, projectId, "x.bin")).toEqual(Buffer.from("123456789"));
  });

  it("一条路径同一时刻至多一条上传中：绕过接口直写第二条，被部分唯一索引拒绝", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-unique");
    await alice.begin(projectId, "u.bin", 1);
    const attempt = db().execute(
      sql`insert into project_docs_uploads (id, project_id, path, declared_bytes, status, reason, created_by_id, created_at, last_active_at)
          values ('0123abcd-1111-2222-8333-444444444444'::uuid, ${projectId}::uuid, 'u.bin', 1, 'uploading', '', ${alice.id}::uuid, now(), now())`,
    );
    await expect(attempt).rejects.toThrow();
    const detail = pgDetail(await attempt.catch((err: unknown) => err));
    expect(detail.code).toBe("23505");
    expect(detail.constraint).toBe("project_docs_uploads_one_open_per_path");
    // 换一条路径就写得进去：索引只管同一个工程同一条路径
    await db().execute(
      sql`insert into project_docs_uploads (id, project_id, path, declared_bytes, status, reason, created_by_id, created_at, last_active_at)
          values ('0123abcd-1111-2222-8333-444444444444'::uuid, ${projectId}::uuid, 'v.bin', 1, 'uploading', '', ${alice.id}::uuid, now(), now())`,
    );
  });
});

describe("追加一片、覆盖的第一片（规格 PD-16、PD-17）", () => {
  it("从 0 写 abc、从 3 写 def：盘上是 abcdef，回 6；再从 0 写：409，文案带盘上字节数", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-append");
    const uploadId = uploadIdOf(await alice.begin(projectId, "f.bin", 6));
    const first = await alice.chunk(projectId, uploadId, 0, new TextEncoder().encode("abc"));
    expect(first.body).toEqual({ size: 3 });
    const second = await alice.chunk(projectId, uploadId, 3, new TextEncoder().encode("def"));
    expect(second.body).toEqual({ size: 6 });
    expect((await readDocFile(stage.root, projectId, "f.bin")).toString()).toBe("abcdef");
    const again = await alice.chunk(projectId, uploadId, 0, new TextEncoder().encode("xyz"));
    expect(again.status).toBe(409);
    expect(again.error?.code).toBe("project_docs_offset_mismatch");
    expect(again.error?.message).toContain("6");
    expect((await uploadRows(db())).find((row) => row.id === uploadId)).toMatchObject({
      received_bytes: 6,
    });
  });

  it("路径是三层深的：三层目录一并建出来", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-deep");
    const uploadId = uploadIdOf(await alice.begin(projectId, "一层/二层/三层/x.bin", 2));
    expect((await alice.chunk(projectId, uploadId, 0, T(2))).status).toBe(200);
    expect(await readDocFile(stage.root, projectId, "一层/二层/三层/x.bin")).toEqual(
      Buffer.from(T(2)),
    );
  });

  it("盘上 19 字节的旧文件，覆盖上传 5 字节：盘上恰是新内容的 5 字节；offset 是 7 且带 replace=1、盘上 3 字节：409", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-replace");
    await putFile(stage.root, projectId, "old.bin", "0123456789012345678");
    const begun = await alice.begin(projectId, "old.bin", 5, true);
    const uploadId = uploadIdOf(begun);
    const replaced = await alice.chunk(projectId, uploadId, 0, T(5, 0x7a), { replace: true });
    expect(replaced.body).toEqual({ size: 5 });
    expect(await readDocFile(stage.root, projectId, "old.bin")).toEqual(Buffer.from(T(5, 0x7a)));
    const other = uploadIdOf(await alice.begin(projectId, "three.bin", 9));
    await alice.chunk(projectId, other, 0, T(3));
    const misplaced = await alice.chunk(projectId, other, 7, T(2), { replace: true });
    expect(misplaced.status).toBe(409);
    expect(misplaced.error?.code).toBe("project_docs_offset_mismatch");
  });

  it("空文件：一片 0 字节把文件建出来，收口 200", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-empty");
    const uploadId = uploadIdOf(await alice.begin(projectId, "空.bin", 0));
    expect((await alice.chunk(projectId, uploadId, 0, new Uint8Array(0))).body).toEqual({
      size: 0,
    });
    const finished = await alice.finish(projectId, uploadId);
    expect(finished.status).toBe(200);
    expect((finished.body as { entry: { size: number } }).entry.size).toBe(0);
  });
});

describe("收口、放弃、没收口的文件也列得出来（规格 PD-20、PD-21、PD-23）", () => {
  it("申报 10 传 5 就收口：409、记录失败、原因带两个数、盘上仍是 5 字节；按 PD-14 再开传（编号相同）、补 5、再收口：200 完成", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-finish");
    const uploadId = uploadIdOf(await alice.begin(projectId, "ten.bin", 10));
    await alice.chunk(projectId, uploadId, 0, T(5));
    const short = await alice.finish(projectId, uploadId);
    expect(short.status).toBe(409);
    expect(short.error?.code).toBe("project_docs_size_mismatch");
    expect(short.error?.message).toBe("盘上 5 字节，申报 10 字节");
    expect((await uploadRows(db())).find((row) => row.id === uploadId)).toMatchObject({
      status: "failed",
      reason: "盘上 5 字节，申报 10 字节",
      received_bytes: 5,
    });
    expect(await readDocFile(stage.root, projectId, "ten.bin")).toHaveLength(5);
    const resumed = await alice.begin(projectId, "ten.bin", 10);
    expect(resumed.body).toMatchObject({ upload: { id: uploadId }, offset: 5 });
    await alice.chunk(projectId, uploadId, 5, T(5));
    const done = await alice.finish(projectId, uploadId);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      upload: { status: "done", receivedBytes: 10, reason: "", finishedAt: expect.any(String) },
      entry: { path: "ten.bin", size: 10, kind: "file" },
    });
    expect((await uploadRows(db())).find((row) => row.id === uploadId)?.status).toBe("done");
  });

  it("收口时给了长度就用它；没落过片就收口 404；放弃后失败、原因如给的字、盘上文件还在；没给原因写「客户端放弃」", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-fail");
    const empty = uploadIdOf(await alice.begin(projectId, "nothing.bin", 5));
    const noFile = await alice.finish(projectId, empty);
    expect(noFile.status).toBe(404);
    expect(noFile.error?.code).toBe("project_docs_not_found");
    const uploadId = uploadIdOf(await alice.begin(projectId, "give-up.bin", 100));
    await alice.chunk(projectId, uploadId, 0, T(10));
    const given = await alice.finish(projectId, uploadId, 10);
    expect(given.status).toBe(200);
    const other = uploadIdOf(await alice.begin(projectId, "other.bin", 100));
    await alice.chunk(projectId, other, 0, T(10));
    const failed = await alice.fail(projectId, other, "用户点了取消");
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ upload: { status: "failed", reason: "用户点了取消" } });
    expect((await readDocFile(stage.root, projectId, "other.bin")).length).toBe(10);
    const third = uploadIdOf(await alice.begin(projectId, "third.bin", 100));
    expect((await alice.fail(projectId, third)).body).toMatchObject({
      upload: { status: "failed", reason: "客户端放弃" },
    });
    expect((await alice.fail(projectId, third)).status).toBe(404);
  });

  it("传一半时列目录：条目在、size 等于已收；下载：字节数相同", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("docs-partial");
    const uploadId = uploadIdOf(await alice.begin(projectId, "part.bin", 100));
    await alice.chunk(projectId, uploadId, 0, T(40));
    const listed = await alice.request(DOCS(projectId).entries);
    expect(listed.status).toBe(200);
    expect((listed.body as { entries: Array<{ path: string; size: number }> }).entries).toEqual([
      expect.objectContaining({
        path: "part.bin",
        size: 40,
        kind: "file",
        mimeType: "application/octet-stream",
      }),
    ]);
    const download = await alice.request(`${DOCS(projectId).download}?path=part.bin`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-length")).toBe("40");
    expect(download.body).toHaveLength(40);
  });
});
