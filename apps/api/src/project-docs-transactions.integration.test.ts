import type { DatabaseHandle, Db } from "@nexus/db";
import { createProjectDocsRepo, type ProjectDocsRepo } from "@nexus/project-docs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, type Reply, type TestApp } from "./testing/kit.ts";
import {
  clearProjectDocs,
  docsEvents,
  listDir,
  putFile,
  readDocFile,
  throwingEventLog,
  throwingRepo,
  uploadRows,
} from "./testing/project-docs-data.ts";
import { BYTES, docsFixture, uploadIdOf } from "./testing/project-docs-routes.ts";
import { DOCS, stageProjectDocs, type ProjectDocsStage } from "./testing/project-docs-stage.ts";
import { clearProjects, leaksPath } from "./testing/projects.ts";

/**
 * 写库和发事件同一个事务（规格 PD-45；设计 10「事件」的「盘上的改动在事务之前」，2026-12-03 T-0091）。
 * 仓储在写入之后抛错、事件写进去之后抛错，两种桩各验几个场合：该回滚的回滚、只回 500、盘上已经改完的不回滚、报错日志带请求号。
 * 最后一条验库那一道的条件更新（独立审查 D-02）。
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

describe("写库和发事件同一个事务（规格 PD-45）", () => {
  /** 这一次请求的报错日志行（级别 50、同一个请求号）。 */
  function errorLines(app: TestApp, reply: Reply): Record<string, unknown>[] {
    return app.log
      .entries()
      .filter((entry) => entry.level === 50 && entry.requestId === reply.requestId);
  }

  it("收口时仓储在写入之后抛错：500，记录还是上传中、没有完成事件；报错日志带着请求号", async () => {
    const local = await stageProjectDocs(database.db, {
      projectDocs: { repo: throwingRepo("settle") },
      troupe: stage,
    });
    try {
      const projectId = await local.alice.newProject("events-tx-finish");
      const uploadId = uploadIdOf(await local.alice.begin(projectId, "a.bin", 3));
      expect((await local.alice.chunk(projectId, uploadId, 0, BYTES)).status).toBe(200);
      const reply = await local.alice.finish(projectId, uploadId);
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect(await docsEvents(db())).toEqual([]);
      expect(await uploadRows(db())).toMatchObject([{ id: uploadId, status: "uploading" }]);
      expect(errorLines(local.app, reply)).toHaveLength(1);
      expect(leaksPath(JSON.stringify(reply.body), local.root)).toBe(false);
    } finally {
      await local.close();
    }
  });

  it("开传时仓储在写入之后抛错：500，新旧记录都没动（同路径上传中的旧记录没有被取消），没有事件", async () => {
    const { projectId } = await docsFixture(stage, "events-tx-begin");
    const before = await uploadRows(db());
    const local = await stageProjectDocs(database.db, {
      projectDocs: { repo: throwingRepo("insert") },
      troupe: stage,
    });
    try {
      const reply = await local.alice.begin(projectId, "e.bin", 3, true);
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect(await uploadRows(db())).toEqual(before);
      expect(await docsEvents(db())).toEqual([]);
      // 真的那一份照常能开：刚才没有留下半截
      const again = await stage.alice.begin(projectId, "e.bin", 3, true);
      expect(again.status).toBe(201);
    } finally {
      await local.close();
    }
  });

  it("追加之后仓储抛错：500，可盘上和记录里都是那 3 字节（追加这一句自己就是事务）；下一片从 3 接着写成；没有事件", async () => {
    const local = await stageProjectDocs(database.db, {
      projectDocs: { repo: throwingRepo("touch") },
      troupe: stage,
    });
    try {
      const projectId = await local.alice.newProject("events-tx-touch");
      const uploadId = uploadIdOf(await local.alice.begin(projectId, "t.bin", 6));
      const reply = await local.alice.chunk(projectId, uploadId, 0, BYTES);
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect(await readDocFile(local.root, projectId, "t.bin")).toEqual(Buffer.from(BYTES));
      expect(await uploadRows(db())).toMatchObject([{ id: uploadId, received_bytes: 3 }]);
      expect(await docsEvents(db())).toEqual([]);
      // 调用方探测一下就知道从 3 接着写；同偏移重来是 409，不会把字节写花
      const retry = await local.alice.chunk(projectId, uploadId, 0, BYTES);
      expect(retry.status).toBe(409);
      const next = await local.alice.chunk(projectId, uploadId, 3, BYTES);
      expect(next.status).toBe(500);
      expect(await readDocFile(local.root, projectId, "t.bin")).toHaveLength(6);
    } finally {
      await local.close();
    }
  });

  it("事件写不进去：改名、写文本、删除各回 500，事件表没有新行，盘上的改动不回滚（改完了才记事件）；每次一条带请求号的报错日志", async () => {
    const local = await stageProjectDocs(database.db, {
      projectDocs: { eventLog: throwingEventLog(stage.app.eventLog) },
      troupe: stage,
    });
    try {
      const { alice } = local;
      const projectId = await alice.newProject("events-tx-disk");
      const base = DOCS(projectId);
      await putFile(local.root, projectId, "a.txt", "v1");
      const renamed = await alice.request(base.entries, {
        method: "PATCH",
        body: { path: "a.txt", name: "b.txt" },
        requestId: "tx-rename",
      });
      expect(renamed.status).toBe(500);
      expect(renamed.error?.code).toBe("internal_error");
      expect(await listDir(local.dirOf(projectId))).toEqual(["b.txt"]);
      const edited = await alice.request(base.content, {
        method: "PUT",
        body: { path: "b.txt", content: "v2" },
        requestId: "tx-edit",
      });
      expect(edited.status).toBe(500);
      expect((await readDocFile(local.root, projectId, "b.txt")).toString()).toBe("v2");
      const removed = await alice.request(`${base.entries}?path=b.txt`, {
        method: "DELETE",
        requestId: "tx-delete",
      });
      expect(removed.status).toBe(500);
      expect(await listDir(local.dirOf(projectId))).toEqual([]);
      expect(await docsEvents(db())).toEqual([]);
      for (const reply of [renamed, edited, removed]) {
        const lines = errorLines(local.app, reply);
        expect(lines, reply.requestId).toHaveLength(1);
        expect(String(lines[0]?.msg)).toContain("工程文档");
      }
      expect(await uploadRows(db())).toEqual([]);
    } finally {
      await local.close();
    }
  });
});

// 库那一道的条件更新（设计 10 裁决 2、状态机；2026-12-03 独立审查 D-02）：用例这一头先按记录的状态拒过一次，
// 可「认领之后、收场之前记录正好被清扫置了失败」那一瞬只有 SQL 自带的 status 条件管得住——原先没有用例够得着它。
describe("收场那句自带的 status 条件", () => {
  it("认领之后、收场之前记录被清扫置了失败（仓储的桩仿那一瞬）：收口、放弃都回 404，清扫写的原因不被盖，没有完成事件", async () => {
    const real = createProjectDocsRepo();
    let armed = false;
    const repo: ProjectDocsRepo = {
      ...real,
      // 上好了膛的 findById：读到行之后，照清扫那一句把这条记录置失败，再把读到的（还是上传中的）那一行交回去。
      async findById(ex, id) {
        const row = await real.findById(ex, id);
        if (armed && row !== undefined) {
          armed = false;
          await real.failIdle(
            ex,
            new Date(stage.clock.now().getTime() + 13 * 60 * 60 * 1000),
            "长时间没有动静",
            new Date(),
          );
        }
        return row;
      },
    };
    const local = await stageProjectDocs(database.db, {
      projectDocs: { repo },
      troupe: stage,
    });
    try {
      const projectId = await local.alice.newProject("tx-settle-condition");
      const finished = uploadIdOf(await local.alice.begin(projectId, "a.bin", 3));
      expect((await local.alice.chunk(projectId, finished, 0, BYTES)).status).toBe(200);
      const abandoned = uploadIdOf(await local.alice.begin(projectId, "b.bin", 3));
      armed = true;
      const done = await local.alice.finish(projectId, finished);
      expect(done.status).toBe(404);
      expect(done.error?.code).toBe("project_docs_not_found");
      expect(await docsEvents(db())).toEqual([]);
      armed = true;
      const given = await local.alice.fail(projectId, abandoned, "调用方给的原因");
      expect(given.status).toBe(404);
      expect(given.error?.code).toBe("project_docs_not_found");
      const rows = await uploadRows(db());
      for (const id of [finished, abandoned]) {
        expect(rows.find((row) => row.id === id)).toMatchObject({
          status: "failed",
          reason: "长时间没有动静",
        });
      }
    } finally {
      await local.close();
    }
  });
});
