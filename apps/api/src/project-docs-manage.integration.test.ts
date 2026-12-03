import type { DatabaseHandle } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import { clearProjects } from "./testing/projects.ts";
import {
  clearProjectDocs,
  entryOf,
  listDir,
  names,
  putFile,
  readDocFile,
} from "./testing/project-docs-data.ts";
import { DOCS, stageProjectDocs, type ProjectDocsStage } from "./testing/project-docs-stage.ts";

/**
 * 管理：改名、复制、移动、删除（规格 PD-29 到 PD-32；设计 10「浏览」「撞名的两类处置」，2026-12-03 T-0091）。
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

describe("改名、复制、移动（规格 PD-29 到 PD-31）", () => {
  it("归档/报.pdf 改成年报表.pdf：仍在归档下；改成已有的名字得「 (1)」；文件夹改名后里面的还在", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-rename");
    const base = DOCS(projectId);
    await putFile(stage.root, projectId, "归档/报.pdf", "a");
    await putFile(stage.root, projectId, "归档/已有.pdf", "b");
    const renamed = await alice.request(base.entries, {
      method: "PATCH",
      body: { path: "归档/报.pdf", name: "年报表.pdf" },
    });
    expect(renamed.status).toBe(200);
    expect(entryOf(renamed)).toMatchObject({
      path: "归档/年报表.pdf",
      name: "年报表.pdf",
      kind: "file",
      size: 1,
    });
    expect(await listDir(join(stage.dirOf(projectId), "归档"))).toEqual(
      ["已有.pdf", "年报表.pdf"].sort(),
    );
    const taken = await alice.request(base.entries, {
      method: "PATCH",
      body: { path: "归档/年报表.pdf", name: "已有.pdf" },
    });
    expect(entryOf(taken).path).toBe("归档/已有 (1).pdf");
    const folder = await alice.request(base.entries, {
      method: "PATCH",
      body: { path: "归档", name: "旧档" },
    });
    expect(entryOf(folder)).toMatchObject({ path: "旧档", kind: "directory", hasChildren: false });
    expect(await readDocFile(stage.root, projectId, "旧档/已有.pdf")).toEqual(Buffer.from("b"));
    expect(await listDir(stage.dirOf(projectId))).toEqual(["旧档"]);
    // 改成同一个名字：什么都不动；不存在的 404；新名字不合规则 400
    const same = await alice.request(base.entries, {
      method: "PATCH",
      body: { path: "旧档", name: "旧档" },
    });
    expect(entryOf(same).path).toBe("旧档");
    const missing = await alice.request(base.entries, {
      method: "PATCH",
      body: { path: "没有", name: "x" },
    });
    expect(missing.status).toBe(404);
    const bad = await alice.request(base.entries, {
      method: "PATCH",
      body: { path: "旧档", name: "a/b" },
    });
    expect(bad.status).toBe(400);
    expect(bad.error?.code).toBe("project_docs_path_invalid");
  });

  it("复制 资料/a.txt 到 备份/：两处都有、内容相同；复制文件夹三层都在；目标已有同名得「 (1)」；destination 省略就是文档根", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-copy");
    const base = DOCS(projectId);
    await putFile(stage.root, projectId, "资料/a.txt", "same");
    await putFile(stage.root, projectId, "资料/子/孙/deep.bin", "deep");
    const copied = await alice.request(base.copy, {
      method: "POST",
      body: { path: "资料/a.txt", destination: "备份" },
    });
    expect(copied.status).toBe(201);
    expect(entryOf(copied)).toMatchObject({ path: "备份/a.txt", kind: "file", size: 4 });
    expect(await readDocFile(stage.root, projectId, "资料/a.txt")).toEqual(Buffer.from("same"));
    expect(await readDocFile(stage.root, projectId, "备份/a.txt")).toEqual(Buffer.from("same"));
    const tree = await alice.request(base.copy, {
      method: "POST",
      body: { path: "资料", destination: "备份" },
    });
    expect(entryOf(tree)).toMatchObject({
      path: "备份/资料",
      kind: "directory",
      hasChildren: true,
    });
    expect(await readDocFile(stage.root, projectId, "备份/资料/子/孙/deep.bin")).toEqual(
      Buffer.from("deep"),
    );
    const twin = await alice.request(base.copy, {
      method: "POST",
      body: { path: "资料/a.txt", destination: "备份" },
    });
    expect(entryOf(twin).path).toBe("备份/a (1).txt");
    const toRoot = await alice.request(base.copy, { method: "POST", body: { path: "备份/a.txt" } });
    expect(entryOf(toRoot).path).toBe("a.txt");
    expect(await readDocFile(stage.root, projectId, "a.txt")).toEqual(Buffer.from("same"));
    // 把文件夹复制进自己的子树：400；不存在的 404；目标是个文件 400
    const intoSelf = await alice.request(base.copy, {
      method: "POST",
      body: { path: "资料", destination: "资料/子" },
    });
    expect(intoSelf.status).toBe(400);
    expect(intoSelf.error?.code).toBe("project_docs_path_invalid");
    const nowhere = await alice.request(base.copy, {
      method: "POST",
      body: { path: "没有", destination: "" },
    });
    expect(nowhere.status).toBe(404);
    const ontoFile = await alice.request(base.copy, {
      method: "POST",
      body: { path: "资料/a.txt", destination: "资料/子/孙/deep.bin" },
    });
    expect(ontoFile.status).toBe(400);
    expect(ontoFile.error?.code).toBe("project_docs_path_invalid");
  });

  it("移动 资料/子/a.txt 到 归档/2026/：源没了、三层目录建出来；把归档移进归档/资料 400；源侧空目录一路清到根而根还在；目标已有同名得「 (1)」", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-move");
    const base = DOCS(projectId);
    await putFile(stage.root, projectId, "资料/子/a.txt", "move me");
    await putFile(stage.root, projectId, "归档/2026/a.txt", "old");
    const moved = await alice.request(base.move, {
      method: "POST",
      body: { path: "资料/子/a.txt", destination: "归档/2026" },
    });
    expect(moved.status).toBe(200);
    expect(entryOf(moved)).toMatchObject({ path: "归档/2026/a (1).txt", kind: "file", size: 7 });
    // 资料和 资料/子 都空了：一路清掉；工程目录还在
    expect(await listDir(stage.dirOf(projectId))).toEqual(["归档"]);
    expect(await readDocFile(stage.root, projectId, "归档/2026/a (1).txt")).toEqual(
      Buffer.from("move me"),
    );
    expect(await readDocFile(stage.root, projectId, "归档/2026/a.txt")).toEqual(Buffer.from("old"));
    const intoSelf = await alice.request(base.move, {
      method: "POST",
      body: { path: "归档", destination: "归档/2026" },
    });
    expect(intoSelf.status).toBe(400);
    expect(intoSelf.error?.code).toBe("project_docs_path_invalid");
    // 目标就是源所在的文件夹：什么都不动
    const sameFolder = await alice.request(base.move, {
      method: "POST",
      body: { path: "归档/2026/a (1).txt", destination: "归档/2026" },
    });
    expect(sameFolder.status).toBe(200);
    expect(entryOf(sameFolder).path).toBe("归档/2026/a (1).txt");
    // 省略 destination：移到文档根；上级没空（还有 a.txt）就留着
    const toRoot = await alice.request(base.move, {
      method: "POST",
      body: { path: "归档/2026/a (1).txt" },
    });
    expect(entryOf(toRoot).path).toBe("a (1).txt");
    expect(await listDir(stage.dirOf(projectId))).toEqual(["a (1).txt", "归档"].sort());
    // 目标文件夹不存在：一并建出来（规格 PD-31）；移一个不存在的 404
    const newTarget = await alice.request(base.move, {
      method: "POST",
      body: { path: "a (1).txt", destination: "新地方/里面" },
    });
    expect(newTarget.status).toBe(200);
    expect(entryOf(newTarget).path).toBe("新地方/里面/a (1).txt");
    expect(await listDir(stage.dirOf(projectId))).toEqual(["归档", "新地方"].sort());
    const noSource = await alice.request(base.move, {
      method: "POST",
      body: { path: "没有.txt", destination: "归档" },
    });
    expect(noSource.status).toBe(404);
  });

  it("只差大小写的改名 a.txt → A.TXT：不分大小写的文件系统（Windows、macOS）上当成同一个文件改名、不落「 (1)」；盘上名字跟着变", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-case-rename");
    await putFile(stage.root, projectId, "a.txt", "same");
    const renamed = await alice.request(DOCS(projectId).entries, {
      method: "PATCH",
      body: { path: "a.txt", name: "A.TXT" },
    });
    expect(renamed.status).toBe(200);
    expect(entryOf(renamed)).toMatchObject({ path: "A.TXT", name: "A.TXT", size: 4 });
    expect(await names(await alice.request(DOCS(projectId).entries))).toEqual(["A.TXT"]);
    expect((await readDocFile(stage.root, projectId, "A.TXT")).toString()).toBe("same");
  });
});

describe("删除（规格 PD-32）", () => {
  it("删 资料包/子/a.pdf：回文件、1 件、10 字节，兄弟在所以上级不清；删 资料包：回文件夹、件数和字节对上，整棵没了", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-delete");
    const base = DOCS(projectId);
    await putFile(stage.root, projectId, "资料包/子/a.pdf", "0123456789");
    await putFile(stage.root, projectId, "资料包/子/b.pdf", "0123456789");
    await putFile(stage.root, projectId, "资料包/top.txt", "tt");
    const one = await alice.request(
      `${base.entries}?path=${encodeURIComponent("资料包/子/a.pdf")}`,
      {
        method: "DELETE",
      },
    );
    expect(one.status).toBe(200);
    expect(one.body).toEqual({ removed: "file", files: 1, bytes: 10 });
    expect(await listDir(join(stage.dirOf(projectId), "资料包", "子"))).toEqual(["b.pdf"]);
    const tree = await alice.request(`${base.entries}?path=${encodeURIComponent("资料包")}`, {
      method: "DELETE",
    });
    expect(tree.status).toBe(200);
    expect(tree.body).toEqual({ removed: "directory", files: 2, bytes: 12 });
    expect(await listDir(stage.dirOf(projectId))).toEqual([]);
  });

  it("删根下最后一个文件后文档根还在；不存在 404；空路径 400；删掉之后变空的上级一并没了", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("entries-delete-2");
    const base = DOCS(projectId);
    await putFile(stage.root, projectId, "only.txt", "1");
    expect(
      (await alice.request(`${base.entries}?path=only.txt`, { method: "DELETE" })).status,
    ).toBe(200);
    expect(await listDir(stage.root)).toContain(projectId);
    expect(await listDir(stage.dirOf(projectId))).toEqual([]);
    await putFile(stage.root, projectId, "资料/子/a.txt", "1");
    await putFile(stage.root, projectId, "资料/keep.txt", "1");
    await alice.request(`${base.entries}?path=${encodeURIComponent("资料/子/a.txt")}`, {
      method: "DELETE",
    });
    expect(await listDir(join(stage.dirOf(projectId), "资料"))).toEqual(["keep.txt"]);
    const missing = await alice.request(`${base.entries}?path=nope`, { method: "DELETE" });
    expect(missing.status).toBe(404);
    expect(missing.error?.code).toBe("not_found");
    // 空串是文档根：不能删（PD-32）；整个 path 不给是形状不合（PD-02）
    const root = await alice.request(`${base.entries}?path=`, { method: "DELETE" });
    expect(root.status).toBe(400);
    expect(root.error?.code).toBe("project_docs_path_invalid");
    const noPath = await alice.request(base.entries, { method: "DELETE" });
    expect(noPath.status).toBe(400);
    expect(noPath.error?.code).toBe("invalid_request");
    expect(await listDir(stage.dirOf(projectId))).toEqual(["资料"]);
  });
});

// 2026-12-03 独立审查 D-05：复制、移动替人建出来的目标文件夹也是新建目录，名字的规则（PD-08）不能从这里绕过去。
describe("复制、移动的目标也过名字的规则（规格 PD-08、PD-30、PD-31；审查 D-05）", () => {
  it("目标的最后一段带控制字符的、超过 255 个码点的都回 400 project_docs_path_invalid，不建出来；首尾空白照 PD-08 去掉", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("manage-target-name");
    const base = DOCS(projectId);
    await putFile(stage.root, projectId, "a.txt", "a");
    for (const destination of ["x\u007fy", "m\u007fn", "a".repeat(256), "上/下\u0001", "a:b"]) {
      for (const [label, path] of [
        ["复制", base.copy],
        ["移动", base.move],
      ] as const) {
        const reply = await alice.request(path, {
          method: "POST",
          body: { path: "a.txt", destination },
        });
        expect(reply.status, `${label} ${JSON.stringify(destination)}`).toBe(400);
        expect(reply.error?.code, `${label} ${JSON.stringify(destination)}`).toBe(
          "project_docs_path_invalid",
        );
      }
    }
    expect(await listDir(stage.dirOf(projectId))).toEqual(["a.txt"]);
    // 目标的第一段只查 PD-07，最后一段照 PD-08 去掉首尾空白；建出来的文件夹用的是去掉空白之后的名字
    const trimmed = await alice.request(base.copy, {
      method: "POST",
      body: { path: "a.txt", destination: " 新地方 " },
    });
    expect(trimmed.status).toBe(201);
    expect(entryOf(trimmed).path).toBe("新地方/a.txt");
    expect(await listDir(stage.dirOf(projectId))).toEqual(["a.txt", "新地方"].sort());
  });
});
