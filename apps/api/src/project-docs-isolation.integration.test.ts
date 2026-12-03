import type { DatabaseHandle, Db } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { remove } from "./testing/deletion.ts";
import { createTestDatabase } from "./testing/kit.ts";
import {
  clearProjectDocs,
  docsEvents,
  eventsOfSource,
  listDir,
  putFile,
  readDocFile,
  uploadRows,
} from "./testing/project-docs-data.ts";
import { BYTES, docsFixture, eighteen } from "./testing/project-docs-routes.ts";
import { DOCS, stageProjectDocs, type ProjectDocsStage } from "./testing/project-docs-stage.ts";
import { clearProjects, countingGit, git, projectsEvents } from "./testing/projects.ts";

/**
 * 和别的模块隔着（规格 PD-10、PD-37、PD-47；设计 10「模块边界」，2026-12-03 T-0091）。
 * 仓库根指到临时目录、用真的 git：数 git 执行器被叫了几次、读裸仓默认分支的提交号。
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

/** 裸仓此刻的样子：默认分支指向的提交号、全部引用。 */
async function bareState(repoDir: string): Promise<{ head: string; refs: string }> {
  return {
    head: await git(["rev-parse", "HEAD"], repoDir),
    refs: await git(["for-each-ref", "--format=%(refname) %(objectname)"], repoDir),
  };
}

describe("文档不进版本库（规格 PD-10、PD-37）", () => {
  it("十八条各打一次、再真传一个文件：git 执行器一次没被叫；裸仓默认分支的提交号和引用不变；仓库根目录清单不变；工程、队列、发布模块的事件数不变", async () => {
    const runner = countingGit();
    const local = await stageProjectDocs(database.db, {
      projects: { git: runner },
      troupe: stage,
    });
    try {
      const { projectId, uploadId } = await docsFixture(local, "isolate-git");
      const repoDir = join(local.projectsRoot, `${projectId}.git`);
      const bare = await bareState(repoDir);
      const before = {
        calls: runner.count(),
        dirs: await listDir(local.projectsRoot),
        projects: (await projectsEvents(db())).length,
        queue: await eventsOfSource(db(), "queue"),
        deploy: await eventsOfSource(db(), "deploy"),
      };
      expect(before.calls).toBeGreaterThan(0);

      const replies = await eighteen(local.alice.request, projectId, uploadId);
      for (const [name, reply] of Object.entries(replies)) {
        // 放弃排在收口之后，那条上传已经完成：404（设计 10 裁决 2）；其余都成
        if (name === "放弃") expect(reply.status, name).toBe(404);
        else expect(reply.status, `${name}：${JSON.stringify(reply.body)}`).toBeLessThan(300);
      }
      // 再走一遍「开传、追加、收口」真落一个新文件
      const uploaded = await local.alice.upload(projectId, "新/传的.bin", BYTES);
      expect(uploaded.status).toBe(200);
      await putFile(local.root, projectId, "直放的.txt", "x");

      expect(runner.count()).toBe(before.calls);
      expect(await bareState(repoDir)).toEqual(bare);
      expect(await listDir(local.projectsRoot)).toEqual(before.dirs);
      expect((await projectsEvents(db())).length).toBe(before.projects);
      expect(await eventsOfSource(db(), "queue")).toBe(before.queue);
      expect(await eventsOfSource(db(), "deploy")).toBe(before.deploy);
      // 文档落在文档根下；工程文档模块自己的事件照发
      expect(await readDocFile(local.root, projectId, "新/传的.bin")).toEqual(Buffer.from(BYTES));
      expect((await docsEvents(db())).length).toBeGreaterThan(0);
    } finally {
      await local.close();
    }
  });
});

describe("工程删掉之后（规格 PD-47）", () => {
  it("删一个传过文件的工程：上传记录一行都没被带走，文档目录和里面的文件还在，裸仓没了；之后创建者和管理员打十八条全是 404", async () => {
    const { alice, chief } = stage;
    const projectId = await alice.newProject("isolate-deleted");
    expect((await alice.upload(projectId, "资料包/报.pdf", BYTES)).status).toBe(200);
    const made = await alice.request(DOCS(projectId).directories, {
      method: "POST",
      body: { path: "空文件夹" },
    });
    expect(made.status).toBe(201);
    const rows = await uploadRows(db());
    expect(rows).toHaveLength(1);
    const uploadId = rows[0]?.id ?? "";

    const deleted = await remove(stage.app.app, alice.cookie, projectId);
    expect(deleted.status).toBe(200);

    expect(await uploadRows(db())).toEqual(rows);
    expect(await listDir(stage.dirOf(projectId))).toEqual(["空文件夹", "资料包"].sort());
    expect(await readDocFile(stage.root, projectId, "资料包/报.pdf")).toEqual(Buffer.from(BYTES));
    expect(await listDir(stage.projectsRoot)).not.toContain(`${projectId}.git`);
    for (const who of [alice, chief]) {
      const replies = await eighteen(who.request, projectId, uploadId);
      for (const [name, reply] of Object.entries(replies))
        expect(reply.status, `${who.id} ${name}`).toBe(404);
    }
    // 十八条都打不动它：盘上的东西原样还在，记录也没多没少
    expect(await listDir(stage.dirOf(projectId))).toEqual(["空文件夹", "资料包"].sort());
    expect(await uploadRows(db())).toEqual(rows);
  });
});
