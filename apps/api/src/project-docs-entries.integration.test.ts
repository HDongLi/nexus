import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import { clearProjects } from "./testing/projects.ts";
import {
  clearProjectDocs,
  entriesOf,
  entryOf,
  listDir,
  names,
  putFile,
  readDocFile,
} from "./testing/project-docs-data.ts";
import { DOCS, stageProjectDocs, type ProjectDocsStage } from "./testing/project-docs-stage.ts";

/**
 * 浏览：列目录、子文件夹、新建目录、新建文件（规格 PD-25 到 PD-28；设计 10「浏览」「撞名的两类处置」，2026-12-03 T-0091）。
 * 改名、复制、移动、删除在 project-docs-manage。
 * 盘上的东西用小抄直接放；动作走十八条路由。
 */

let database: DatabaseHandle;
let stage: ProjectDocsStage;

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

describe("列目录、子文件夹（规格 PD-25、PD-26）", () => {
  it("放 b.txt、A/、a.pdf、B/c.txt：列根回 A、B、a.pdf、b.txt，hasChildren 各是真假；列不存在的 404；列 a.pdf 400", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-list");
    await putFile(stage.root, projectId, "b.txt", "b");
    await putFile(stage.root, projectId, "a.pdf", "0123456789");
    await putFile(stage.root, projectId, "B/c.txt", "c");
    await putFile(stage.root, projectId, "A/keep.txt", "k");
    const root = await alice.request(DOCS(projectId).entries);
    expect(root.status).toBe(200);
    expect(root.body).toMatchObject({ truncated: false });
    expect(names(root)).toEqual(["A", "B", "a.pdf", "b.txt"]);
    expect(
      entriesOf(root).map((entry) => [entry.kind, entry.hasChildren, entry.size, entry.mimeType]),
    ).toEqual([
      ["directory", false, 0, ""],
      ["directory", false, 0, ""],
      ["file", false, 10, "application/pdf"],
      ["file", false, 1, "text/plain"],
    ]);
    expect(Object.keys(entriesOf(root)[0] ?? {}).sort()).toEqual([
      "hasChildren",
      "kind",
      "mimeType",
      "modifiedAt",
      "name",
      "path",
      "size",
    ]);
    expect(entriesOf(root)[0]?.name).toBe("A");
    // path 省略和空串都是根；反斜杠、尾部斜杠都认
    expect(names(await alice.request(`${DOCS(projectId).entries}?path=`))).toEqual([
      "A",
      "B",
      "a.pdf",
      "b.txt",
    ]);
    expect(names(await alice.request(`${DOCS(projectId).entries}?path=B%5C`))).toEqual(["B/c.txt"]);
    expect((await alice.request(`${DOCS(projectId).entries}?path=nope`)).status).toBe(404);
    const onFile = await alice.request(`${DOCS(projectId).entries}?path=a.pdf`);
    expect(onFile.status).toBe(400);
    expect(onFile.error?.code).toBe("project_docs_path_invalid");
  });

  it("大小写按平台文件系统的语义：Linux 上 a.txt 与 A.txt 两个都在、先后按原名（A.txt 在前）；Windows 上第二个得到「 (1)」", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-case");
    const first = await alice.request(DOCS(projectId).files, {
      method: "POST",
      body: { path: "a.txt" },
    });
    const second = await alice.request(DOCS(projectId).files, {
      method: "POST",
      body: { path: "A.txt" },
    });
    expect(first.status).toBe(201);
    if (process.platform === "win32") {
      expect(entryOf(second).path).toBe("A (1).txt");
    } else {
      expect(entryOf(second).path).toBe("A.txt");
      expect(names(await alice.request(DOCS(projectId).entries))).toEqual(["A.txt", "a.txt"]);
    }
  });

  it("三层深的目录：逐层读子文件夹，每层回的那几个对上；直接读第三层的条目 200，不依赖之前读过什么", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-tree");
    await putFile(stage.root, projectId, "顶层/中层/底层/x.txt", "x");
    await putFile(stage.root, projectId, "顶层/另一个/h.txt", "h");
    await putFile(stage.root, projectId, "顶层/散文件.txt", "s");
    const top = await alice.request(DOCS(projectId).tree);
    expect(top.body).toEqual({
      entries: [expect.objectContaining({ path: "顶层", kind: "directory", hasChildren: true })],
    });
    const mid = await alice.request(`${DOCS(projectId).tree}?path=顶层`);
    expect(names(mid)).toEqual(["顶层/中层", "顶层/另一个"]);
    expect(entriesOf(mid).map((entry) => entry.hasChildren)).toEqual([true, false]);
    const leaf = await alice.request(
      `${DOCS(projectId).tree}?path=${encodeURIComponent("顶层/中层")}`,
    );
    expect(names(leaf)).toEqual(["顶层/中层/底层"]);
    const deep = await alice.request(
      `${DOCS(projectId).entries}?path=${encodeURIComponent("顶层/中层/底层")}`,
    );
    expect(deep.status).toBe(200);
    expect(names(deep)).toEqual(["顶层/中层/底层/x.txt"]);
  });
});

describe("新建目录、新建文件（规格 PD-27、PD-28）", () => {
  it("新建后列目录有它、hasChildren 假；再建一个同名的 409、原目录还在；和文件同名也 409；父目录不存在 404", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-mkdir");
    const base = DOCS(projectId);
    const made = await alice.request(base.directories, {
      method: "POST",
      body: { path: "资料包" },
    });
    expect(made.status).toBe(201);
    expect(entryOf(made)).toMatchObject({
      path: "资料包",
      name: "资料包",
      kind: "directory",
      size: 0,
      mimeType: "",
      hasChildren: false,
    });
    expect(names(await alice.request(base.entries))).toEqual(["资料包"]);
    const again = await alice.request(base.directories, {
      method: "POST",
      body: { path: "资料包" },
    });
    expect(again.status).toBe(409);
    expect(again.error?.code).toBe("project_docs_conflict");
    expect(await listDir(stage.dirOf(projectId))).toEqual(["资料包"]);
    await putFile(stage.root, projectId, "占着.txt", "x");
    const onFile = await alice.request(base.directories, {
      method: "POST",
      body: { path: "占着.txt" },
    });
    expect(onFile.status).toBe(409);
    const noParent = await alice.request(base.directories, {
      method: "POST",
      body: { path: "没有/子" },
    });
    expect(noParent.status).toBe(404);
    expect(noParent.error?.code).toBe("not_found");
    // 名字去掉首尾空白之后存下去
    const trimmed = await alice.request(base.directories, {
      method: "POST",
      body: { path: " 归档 " },
    });
    expect(entryOf(trimmed).path).toBe("归档");
    expect(await listDir(stage.dirOf(projectId))).toEqual(["占着.txt", "归档", "资料包"].sort());
  });

  it("新建 说明.txt 是 0 字节；再新建一个得 说明 (1).txt，原文件不动", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-touch");
    const base = DOCS(projectId);
    const first = await alice.request(base.files, { method: "POST", body: { path: "说明.txt" } });
    expect(first.status).toBe(201);
    expect(entryOf(first)).toMatchObject({
      path: "说明.txt",
      kind: "file",
      size: 0,
      mimeType: "text/plain",
      hasChildren: false,
    });
    await putFile(stage.root, projectId, "说明.txt", "写过了");
    const second = await alice.request(base.files, { method: "POST", body: { path: "说明.txt" } });
    expect(entryOf(second).path).toBe("说明 (1).txt");
    const third = await alice.request(base.files, { method: "POST", body: { path: "说明.txt" } });
    expect(entryOf(third).path).toBe("说明 (2).txt");
    expect((await readDocFile(stage.root, projectId, "说明.txt")).toString()).toBe("写过了");
    expect(await readDocFile(stage.root, projectId, "说明 (1).txt")).toHaveLength(0);
    // 上级文件夹不在：404，和新建目录一样（盘上什么都不建）
    const noParent = await alice.request(base.files, {
      method: "POST",
      body: { path: "没有/新文件.txt" },
    });
    expect(noParent.status).toBe(404);
    expect(noParent.error?.code).toBe("not_found");
    expect(await listDir(stage.dirOf(projectId))).toEqual(
      ["说明 (1).txt", "说明 (2).txt", "说明.txt"].sort(),
    );
  });
});
