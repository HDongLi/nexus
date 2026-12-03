import type { DatabaseHandle, Db } from "@nexus/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, type Reply } from "./testing/kit.ts";
import {
  clearProjectDocs,
  listDir,
  putFile,
  readDocFile,
  uploadRows,
} from "./testing/project-docs-data.ts";
import { DOCS, stageProjectDocs, type ProjectDocsStage } from "./testing/project-docs-stage.ts";
import { clearProjects } from "./testing/projects.ts";

/**
 * 路径墙的两处补查（2026-12-03 独立审查 D-01 和观察（b）；规格 PD-07、PD-08）：伪造的路径、建不出来的名字，
 * 都在路径墙这一层回 400，不到文件系统那一层去（到了那里会变成 500 和一条报错日志）。
 */

let database: DatabaseHandle;
let stage: ProjectDocsStage;
const db = (): Db => database.db;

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
// 路径墙的两处补查（2026-12-03 独立审查 D-01 和观察（b））：伪造的路径、建不出来的名字，都在路径墙这一层回 400，不到文件系统那一层去。
describe("路径墙补查：控制字符和保留字符", () => {
  /** 以甲的身份、带一个路径参数打九条读的（和不建名字的）路由。 */
  function readers(alice: ProjectDocsStage["alice"], projectId: string) {
    const base = DOCS(projectId);
    const at = (path: string): string => encodeURIComponent(path);
    return [
      ["列目录", (path: string) => alice.request(`${base.entries}?path=${at(path)}`)],
      ["子文件夹", (path: string) => alice.request(`${base.tree}?path=${at(path)}`)],
      ["下载", (path: string) => alice.request(`${base.download}?path=${at(path)}`)],
      ["读文本", (path: string) => alice.request(`${base.content}?path=${at(path)}`)],
      [
        "写文本",
        (path: string) =>
          alice.request(base.content, { method: "PUT", body: { path, content: "x" } }),
      ],
      [
        "删除",
        (path: string) => alice.request(`${base.entries}?path=${at(path)}`, { method: "DELETE" }),
      ],
      ["探测", (path: string) => alice.probe(projectId, path)],
      [
        "复制的目标",
        (path: string) =>
          alice.request(base.copy, { method: "POST", body: { path: "b.txt", destination: path } }),
      ],
      [
        "移动的目标",
        (path: string) =>
          alice.request(base.move, { method: "POST", body: { path: "b.txt", destination: path } }),
      ],
    ] as Array<[string, (path: string) => Promise<Reply>]>;
  }

  it("带 NUL 的相对路径在九条路由上都回 400 project_docs_path_invalid（审查 D-01：原先走到文件系统那一层回 500）；别的控制字符同样拦在路径墙", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("guards-nul");
    await putFile(stage.root, projectId, "b.txt", "b");
    const routes = readers(alice, projectId);
    expect(routes).toHaveLength(9);
    const errorsBefore = stage.app.log.entries().filter((entry) => entry.level === 50).length;
    for (const path of ["a\u0000b", "\u0000", "b.txt\u0000"]) {
      for (const [name, send] of routes) {
        const reply = await send(path);
        expect(reply.status, `${name} ${JSON.stringify(path)}`).toBe(400);
        expect(reply.error?.code, `${name} ${JSON.stringify(path)}`).toBe(
          "project_docs_path_invalid",
        );
      }
    }
    for (const path of ["a\tb", "a\nb", "a\u0001b", "a\u007fb", "夹\u0000在中间/c.txt"]) {
      for (const [name, send] of routes)
        expect((await send(path)).status, `${name} ${JSON.stringify(path)}`).toBe(400);
    }
    expect(await listDir(stage.dirOf(projectId))).toEqual(["b.txt"]);
    expect(await readDocFile(stage.root, projectId, "b.txt")).toEqual(Buffer.from("b"));
    // 一条报错日志都没有：这些不是故障，是路径不对
    expect(stage.app.log.entries().filter((entry) => entry.level === 50)).toHaveLength(
      errorsBefore,
    );
  });

  it("名字含文件系统保留字符的（冒号、小于号、大于号、双引号、竖线、问号、星号）在六个入口都回 400 project_docs_path_invalid（2026-12-03 勘误）", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("guards-reserved");
    await putFile(stage.root, projectId, "b.txt", "b");
    const base = DOCS(projectId);
    const entries: Array<[string, (name: string) => Promise<Reply>]> = [
      [
        "新建目录",
        (name) => alice.request(base.directories, { method: "POST", body: { path: name } }),
      ],
      ["新建文件", (name) => alice.request(base.files, { method: "POST", body: { path: name } })],
      [
        "改名",
        (name) => alice.request(base.entries, { method: "PATCH", body: { path: "b.txt", name } }),
      ],
      ["开传", (name) => alice.begin(projectId, name, 3)],
      [
        "复制的目标",
        (name) =>
          alice.request(base.copy, { method: "POST", body: { path: "b.txt", destination: name } }),
      ],
      [
        "移动的目标",
        (name) =>
          alice.request(base.move, { method: "POST", body: { path: "b.txt", destination: name } }),
      ],
    ];
    for (const reserved of [":", "<", ">", '"', "|", "?", "*"]) {
      for (const name of [`a${reserved}b`, `${reserved}打头`, `收尾${reserved}.txt`]) {
        for (const [label, send] of entries) {
          const reply = await send(name);
          expect(reply.status, `${label} ${name}`).toBe(400);
          expect(reply.error?.code, `${label} ${name}`).toBe("project_docs_path_invalid");
        }
      }
    }
    expect(await listDir(stage.dirOf(projectId))).toEqual(["b.txt"]);
    expect(await readDocFile(stage.root, projectId, "b.txt")).toEqual(Buffer.from("b"));
    expect(await uploadRows(db())).toEqual([]);
    // 保留字符之外的标点照收
    expect(
      (
        await alice.request(base.directories, {
          method: "POST",
          body: { path: "it's;ok,的文件夹" },
        })
      ).status,
    ).toBe(201);
  });
});
