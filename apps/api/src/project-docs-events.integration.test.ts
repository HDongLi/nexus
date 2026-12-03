import type { DatabaseHandle, Db } from "@nexus/db";
import { createNodeFiles, type Files } from "@nexus/project-docs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, type Reply } from "./testing/kit.ts";
import {
  clearProjectDocs,
  docsEvents,
  listDir,
  putFile,
  uploadRows,
} from "./testing/project-docs-data.ts";
import { BYTES, docsFixture, eighteen, uploadIdOf } from "./testing/project-docs-routes.ts";
import {
  DOCS,
  sender,
  stageProjectDocs,
  type Person,
  type ProjectDocsStage,
  type SendInit,
} from "./testing/project-docs-stage.ts";
import { clearProjects, leaksPath } from "./testing/projects.ts";

/**
 * 三个事件、位置不外漏（规格 PD-43、PD-44、PD-04；设计 10「事件」「人话句子」，2026-12-03 T-0091）。
 * 同事务（规格 PD-45）在 project-docs-transactions。事件直读事件表；请求号是测试自己给的 x-request-id，和回应头、事件的 traceId 三处对上。
 */

let database: DatabaseHandle;
let stage: ProjectDocsStage;
const db = (): Db => database.db;

const CHANGED = "project-docs.entry.changed";
const DELETED = "project-docs.entry.deleted";
const UPLOADED = "project-docs.file.uploaded";
const TEXT = "写进去的正文，事件里不该有";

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

/**
 * 一串会发事件的场景：盘上先放 资料/留.txt，然后新建目录、新建文件、改名、复制、移动、写文本、删除、传完一个文件。
 * 回每个场景的回应（按先后；倒数第三个是开传、倒数第二个是追加一片，这两个不发事件）。
 */
async function scenario(who: Person, projectId: string): Promise<Reply[]> {
  const base = DOCS(projectId);
  const sent: Reply[] = [];
  const step = async (path: string, init: SendInit): Promise<Reply> => {
    const reply = await who.request(path, {
      ...init,
      requestId: `docs-${String(sent.length + 1).padStart(2, "0")}`,
    });
    expect(reply.status, JSON.stringify(reply.body)).toBeGreaterThanOrEqual(200);
    expect(reply.status, JSON.stringify(reply.body)).toBeLessThan(300);
    sent.push(reply);
    return reply;
  };
  await step(base.directories, { method: "POST", body: { path: "资料" } });
  await putFile(stage.root, projectId, "资料/留.txt", "0123456789");
  await step(base.files, { method: "POST", body: { path: "资料/说明.txt" } });
  await step(base.entries, {
    method: "PATCH",
    body: { path: "资料/说明.txt", name: "读我.txt" },
  });
  await step(base.copy, { method: "POST", body: { path: "资料/读我.txt", destination: "备份" } });
  await step(base.move, { method: "POST", body: { path: "备份/读我.txt", destination: "归档" } });
  await step(base.content, { method: "PUT", body: { path: "归档/读我.txt", content: TEXT } });
  await step(`${base.entries}?path=${encodeURIComponent("资料")}`, { method: "DELETE" });
  const begun = await step(base.uploads, { method: "POST", body: { path: "包/报.pdf", size: 3 } });
  await step(`${base.uploads}/${uploadIdOf(begun)}/chunks?offset=0`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "content-length": "3" },
    rawBody: BYTES,
  });
  await step(`${base.uploads}/${uploadIdOf(begun)}/finish`, { method: "POST", body: {} });
  return sent;
}

describe("三个事件逐场景对表（规格 PD-43、PD-44）", () => {
  it("新建目录、新建文件、改名、复制、移动、写文本各一条 entry.changed，删除一条 entry.deleted，收口一条 file.uploaded：类型、来源、主题、键集合、操作者逐条对上", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("events-scope");
    await scenario(alice, projectId);
    const events = await docsEvents(db());
    expect(events.map((event) => event.type)).toEqual([
      CHANGED,
      CHANGED,
      CHANGED,
      CHANGED,
      CHANGED,
      CHANGED,
      DELETED,
      UPLOADED,
    ]);
    const uploadId = (await uploadRows(db()))[0]?.id;
    const actor = alice.id;
    expect(events.map((event) => event.payload)).toEqual([
      { projectId, path: "资料", action: "created", actorId: actor },
      { projectId, path: "资料/说明.txt", action: "created", actorId: actor },
      { projectId, path: "资料/读我.txt", action: "renamed", actorId: actor },
      { projectId, path: "备份/读我.txt", action: "copied", actorId: actor },
      { projectId, path: "归档/读我.txt", action: "moved", actorId: actor },
      { projectId, path: "归档/读我.txt", action: "edited", actorId: actor },
      // 资料 里剩两样：直放的 留.txt（10 字节）和改名后的 读我.txt（0 字节）
      { projectId, path: "资料", kind: "directory", files: 2, bytes: 10, actorId: actor },
      { projectId, uploadId, path: "包/报.pdf", size: 3, actorId: actor },
    ]);
    const keys = [
      ["action", "actorId", "path", "projectId"],
      ["action", "actorId", "path", "projectId"],
      ["action", "actorId", "path", "projectId"],
      ["action", "actorId", "path", "projectId"],
      ["action", "actorId", "path", "projectId"],
      ["action", "actorId", "path", "projectId"],
      ["actorId", "bytes", "files", "kind", "path", "projectId"],
      ["actorId", "path", "projectId", "size", "uploadId"],
    ];
    expect(events.map((event) => Object.keys(event.payload).sort())).toEqual(keys);
    expect(events.map((event) => [event.source, event.subject])).toEqual(
      events.map(() => ["project-docs", projectId]),
    );
  });

  it("每个事件的 traceId 等于那一请求回应头的 x-request-id；开传、追加一片的请求号不出现在任何事件上", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("events-trace");
    const sent = await scenario(alice, projectId);
    const events = await docsEvents(db());
    expect(events.map((event) => event.trace_id)).toEqual([
      ...sent.slice(0, 7).map((reply) => reply.requestId),
      sent[9]?.requestId,
    ]);
    expect(events.every((event) => event.trace_id?.startsWith("docs-"))).toBe(true);
    const quiet = new Set([sent[7]?.requestId, sent[8]?.requestId]);
    expect(events.filter((event) => quiet.has(event.trace_id ?? ""))).toEqual([]);
  });

  it("请求号由平台生成的请求（调用方没给）：事件的 traceId 照样等于回应头里那个", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("events-trace-auto");
    const reply = await alice.request(DOCS(projectId).directories, {
      method: "POST",
      body: { path: "资料" },
    });
    expect(reply.status).toBe(201);
    const events = await docsEvents(db());
    expect(events).toHaveLength(1);
    expect(events[0]?.trace_id).toBe(reply.requestId);
    expect(reply.requestId).not.toBe("");
  });

  it("事件序列化之后不含文档根的值、写进文件的文本", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("events-leak");
    await scenario(alice, projectId);
    const events = await docsEvents(db());
    expect(events).toHaveLength(8);
    for (const event of events) {
      const text = JSON.stringify(event);
      expect(leaksPath(text, stage.root), event.type).toBe(false);
      expect(text, event.type).not.toContain(TEXT);
      expect(text, event.type).not.toContain("归档/读我.txt/..");
    }
  });

  it("读、搜索、下载、探测、开传、追加、放弃各一次：事件表没有新行；清扫那一轮也不发（规格 PD-39 的勘误）", async () => {
    const { alice } = stage;
    const { projectId, uploadId } = await docsFixture(stage, "events-quiet");
    const base = DOCS(projectId);
    expect((await uploadRows(db())).length).toBe(1);
    const replies = await Promise.all([
      alice.request(base.entries),
      alice.request(base.tree),
      alice.request(`${base.search}?q=b`),
      alice.request(`${base.download}?path=b.txt`),
      alice.request(`${base.content}?path=b.txt`),
      alice.request(`${base.uploads}?path=e.bin`),
      alice.request(base.location),
      alice.begin(projectId, "新.bin", 3),
      alice.chunk(projectId, uploadId, 0, BYTES),
    ]);
    // 开传是新建：201；其余 200
    for (const reply of replies.slice(0, -2))
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(replies.at(-2)?.status).toBe(201);
    expect(replies.at(-1)?.status).toBe(200);
    expect((await alice.fail(projectId, uploadId, "不传了")).status).toBe(200);
    expect(await docsEvents(db())).toEqual([]);
    await stage.sweepNow();
    expect(await docsEvents(db())).toEqual([]);
  });
});

describe("位置不外漏（规格 PD-04）", () => {
  it("十七条路由（给出位置那条除外）逐条打，成功和失败的回应正文、下载的头里都不含文档根的值", async () => {
    const { projectId, uploadId } = await docsFixture(stage, "leak-bodies");
    const leak = (text: string): boolean => leaksPath(text, stage.root);
    const ok = await eighteen(stage.alice.request, projectId, uploadId);
    const denied = await eighteen(stage.carol.request, projectId, uploadId);
    const bad = await eighteen(sender(stage.app.app), projectId, uploadId);
    for (const [name, reply] of Object.entries(ok)) {
      if (name === "给出位置") {
        expect((reply.body as { location: string }).location).toBe(stage.dirOf(projectId));
        continue;
      }
      expect(leak(JSON.stringify(reply.body)), name).toBe(false);
      expect(leak(JSON.stringify([...reply.headers])), name).toBe(false);
    }
    for (const table of [denied, bad])
      for (const [name, reply] of Object.entries(table))
        expect(leak(JSON.stringify(reply.body)), name).toBe(false);
  });

  it("文件系统那一层在改名时报带路径的错：500，message 是一句人话、回应里没有那个路径；日志里有同一请求号的报错行，原文在里面", async () => {
    const root = await mkdtemp(join(tmpdir(), "nexus-docs-root-stub-"));
    const files: Files = {
      ...createNodeFiles(root),
      async rename(from, to) {
        throw new Error(`桩：改名没有成（${from} → ${to}）`);
      },
    };
    const local = await stageProjectDocs(database.db, {
      root,
      projectDocs: { files },
      troupe: stage,
    });
    try {
      const projectId = await local.alice.newProject("leak-rename");
      await putFile(root, projectId, "a.txt", "a");
      const reply = await local.alice.request(DOCS(projectId).entries, {
        method: "PATCH",
        body: { path: "a.txt", name: "b.txt" },
        requestId: "leak-rename-1",
      });
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect(reply.error?.message).toBe("服务器内部错误。带上请求号找管理员看日志");
      expect(leaksPath(JSON.stringify(reply.body), root)).toBe(false);
      const lines = local.app.log
        .entries()
        .filter((entry) => entry.level === 50 && entry.requestId === "leak-rename-1");
      expect(lines).toHaveLength(1);
      expect(String(lines[0]?.msg)).toContain("工程文档");
      expect(leaksPath(JSON.stringify(lines[0]), root)).toBe(true);
      expect(JSON.stringify(lines[0])).toContain("桩：改名没有成");
      // 事件表里没有东西：盘上没改成，也就没有事件
      expect(await docsEvents(db())).toEqual([]);
    } finally {
      await local.close();
    }
  });

  it("给出位置：同组的乙 200、是总目录下的工程目录；不同组的丙 404；目录建没建出来都回", async () => {
    const { alice, bob, carol } = stage;
    const projectId = await alice.newProject("leak-location");
    expect(await listDir(stage.dirOf(projectId))).toEqual([]);
    const bobReply = await bob.request(DOCS(projectId).location);
    expect(bobReply.status).toBe(200);
    expect(Object.keys(bobReply.body as object)).toEqual(["location"]);
    expect((bobReply.body as { location: string }).location).toBe(stage.dirOf(projectId));
    await putFile(stage.root, projectId, "a.txt", "a");
    expect(await (await bob.request(DOCS(projectId).location)).body).toEqual({
      location: stage.dirOf(projectId),
    });
    const carolReply = await carol.request(DOCS(projectId).location);
    expect(carolReply.status).toBe(404);
    expect(carolReply.error?.code).toBe("not_found");
  });
});
