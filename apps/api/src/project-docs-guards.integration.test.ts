import type { DatabaseHandle, Db } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, type Reply } from "./testing/kit.ts";
import {
  clearProjectDocs,
  docsEvents,
  listDir,
  putFile,
  uploadRows,
} from "./testing/project-docs-data.ts";
import { BYTES, docsFixture, eighteen, OCTET, stripped } from "./testing/project-docs-routes.ts";
import {
  DOCS,
  sender,
  stageProjectDocs,
  type ProjectDocsStage,
  type Send,
} from "./testing/project-docs-stage.ts";
import { clearProjects } from "./testing/projects.ts";

/**
 * 形状不合、看不见、没登录（规格 PD-02、PD-03、PD-05、PD-41、PD-42；设计 10「权限」，2026-12-03 T-0091）。
 * 看不见和不存在去掉请求号后逐字相等；未登录一律 401，回环来源、X-Forwarded-For 也是；可见性判定换成恒假的桩：十八条全是 404。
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

describe("形状不合（规格 PD-02）", () => {
  it("缺 path、uploadId 不是 UUID、offset 不是整数、overwrite 不是布尔、多一个键各回 400 invalid_request；记录数、事件数、总目录清单都不变", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("guards-shape");
    const before = {
      rows: (await uploadRows(db())).length,
      events: (await docsEvents(db())).length,
      root: await listDir(stage.root),
    };
    const base = DOCS(projectId);
    const ghost = randomUUID();
    const bad: Array<[string, Promise<Reply>]> = [
      ["缺 path", alice.request(base.directories, { method: "POST", body: {} })],
      [
        "uploadId 不是 UUID",
        alice.request(`${base.uploads}/not-a-uuid/finish`, { method: "POST", body: {} }),
      ],
      ["projectId 不是 UUID", alice.request(`/api/v1/projects/nope/docs/entries`)],
      [
        "offset 不是整数",
        alice.request(`${base.uploads}/${ghost}/chunks?offset=abc`, {
          method: "POST",
          headers: OCTET,
          rawBody: BYTES,
        }),
      ],
      [
        "offset 是负数",
        alice.request(`${base.uploads}/${ghost}/chunks?offset=-1`, {
          method: "POST",
          headers: OCTET,
          rawBody: BYTES,
        }),
      ],
      [
        "offset 缺",
        alice.request(`${base.uploads}/${ghost}/chunks`, {
          method: "POST",
          headers: OCTET,
          rawBody: BYTES,
        }),
      ],
      [
        "overwrite 不是布尔",
        alice.request(base.uploads, {
          method: "POST",
          body: { path: "a.bin", size: 3, overwrite: "yes" },
        }),
      ],
      [
        "多一个键",
        alice.request(base.files, { method: "POST", body: { path: "a.txt", extra: 1 } }),
      ],
      ["查询串多一个键", alice.request(`${base.entries}?path=a&limit=1`)],
      [
        "size 是小数",
        alice.request(base.uploads, { method: "POST", body: { path: "a.bin", size: 1.5 } }),
      ],
      [
        "size 是负数",
        alice.request(base.uploads, { method: "POST", body: { path: "a.bin", size: -1 } }),
      ],
      [
        "replace 不是 1",
        alice.request(`${base.uploads}/${ghost}/chunks?offset=0&replace=true`, {
          method: "POST",
          headers: OCTET,
          rawBody: BYTES,
        }),
      ],
      [
        "error 超过 200 个码点",
        alice.request(`${base.uploads}/${ghost}/fail`, {
          method: "POST",
          body: { error: "x".repeat(201) },
        }),
      ],
      ["path 不是字符串", alice.request(base.directories, { method: "POST", body: { path: 1 } })],
    ];
    for (const [name, pending] of bad) {
      const reply = await pending;
      expect(reply.status, `${name}：${JSON.stringify(reply.body)}`).toBe(400);
      expect(reply.error?.code, name).toBe("invalid_request");
    }
    expect((await uploadRows(db())).length).toBe(before.rows);
    expect((await docsEvents(db())).length).toBe(before.events);
    expect(await listDir(stage.root)).toEqual(before.root);
  });

  it("PD-07 的每一种非法相对路径回 400 project_docs_path_invalid，同样不动盘", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("guards-path");
    const base = DOCS(projectId);
    for (const path of [
      "../escape.zip",
      "a/../../b",
      "/a",
      "a//b",
      ".",
      "a/./b",
      "..",
      "a\\..\\b",
    ]) {
      for (const reply of await Promise.all([
        alice.request(`${base.download}?path=${encodeURIComponent(path)}`),
        alice.request(`${base.uploads}?path=${encodeURIComponent(path)}`),
        alice.request(base.directories, { method: "POST", body: { path } }),
      ])) {
        expect(reply.status, path).toBe(400);
        expect(reply.error?.code, path).toBe("project_docs_path_invalid");
      }
    }
    expect(await listDir(stage.root)).toEqual([]);
  });

  it("名字不合 PD-08（新建目录、改名、开传）回 400 project_docs_path_invalid；开传路径里的首尾空白按 PD-08 归一", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("guards-name");
    const base = DOCS(projectId);
    for (const path of ["a/..", "a/" + "b".repeat(256)]) {
      const made = await alice.request(base.directories, { method: "POST", body: { path } });
      expect(made.status, path).toBe(400);
      expect(made.error?.code).toBe("project_docs_path_invalid");
      const begun = await alice.begin(projectId, path, 1);
      expect(begun.status, path).toBe(400);
      expect(begun.error?.code).toBe("project_docs_path_invalid");
    }
    await putFile(stage.root, projectId, "b.txt", "b");
    const renamed = await alice.request(base.entries, {
      method: "PATCH",
      body: { path: "b.txt", name: "a/b" },
    });
    expect(renamed.status).toBe(400);
    expect(renamed.error?.code).toBe("project_docs_path_invalid");
    const trimmed = await alice.begin(projectId, "资料包/ 报.pdf ", 1);
    expect(trimmed.status).toBe(201);
    expect(trimmed.body).toMatchObject({ upload: { path: "资料包/报.pdf" } });
  });

  it("开传的路径上是文件夹 400 project_docs_path_invalid，不开记录", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("guards-wall");
    await putFile(stage.root, projectId, "文件夹/里面.txt", "x");
    const onFolder = await alice.begin(projectId, "文件夹", 1);
    expect(onFolder.status).toBe(400);
    expect(onFolder.error?.code).toBe("project_docs_path_invalid");
    expect(await uploadRows(db())).toHaveLength(0);
  });
});

describe("看得见就能读写，看不见一律 404（规格 PD-03、PD-41、PD-42）", () => {
  // 十八条逐条打的结局（放弃排在收口之后：那条上传已完成，是 404——裁决 2）
  const OUTCOMES: Record<string, number> = {
    列目录: 200,
    子文件夹: 200,
    新建目录: 201,
    新建文件: 201,
    改名: 200,
    复制: 201,
    移动: 200,
    删除: 200,
    下载: 200,
    读文本: 200,
    写文本: 200,
    搜索: 200,
    给出位置: 200,
    探测: 200,
    开传: 201,
    追加一片: 200,
    收口: 200,
    放弃: 404,
  };

  it("同组的乙对甲的工程十八条逐条打都成；不在组里的管理员看得见全部，逐条打结局相同（规格 PD-41：看得见就能读写）", async () => {
    for (const [who, slug] of [
      [stage.bob, "guards-bob"],
      [stage.chief, "guards-chief"],
    ] as const) {
      const { projectId, uploadId } = await docsFixture(stage, slug);
      const replies = await eighteen(who.request, projectId, uploadId);
      expect(Object.keys(replies)).toHaveLength(18);
      for (const [name, reply] of Object.entries(replies))
        expect(reply.status, `${slug} ${name}：${JSON.stringify(reply.body)}`).toBe(OUTCOMES[name]);
    }
  });

  it("不同组的丙逐条打都是 404 not_found，去掉 requestId 后与访问不存在的编号逐字相等", async () => {
    const { carol } = stage;
    const { projectId, uploadId } = await docsFixture(stage, "guards-carol");
    const mine = await eighteen(carol.request, projectId, uploadId);
    const ghost = await eighteen(carol.request, randomUUID(), randomUUID());
    for (const name of Object.keys(mine)) {
      expect(mine[name]?.status, `${name}：${JSON.stringify(mine[name]?.body)}`).toBe(404);
      expect(mine[name]?.error?.code, name).toBe("not_found");
      expect(stripped(mine[name]), name).toEqual(stripped(ghost[name]));
    }
  });

  it("可见性判定换成恒假的桩：非管理员十八条全是 404，管理员也一样（判据自己认）", async () => {
    const local = await stageProjectDocs(database.db, {
      projectDocs: { canSeeProject: async () => false },
      troupe: stage,
    });
    try {
      const { projectId, uploadId } = await docsFixture(stage, "guards-blind");
      for (const who of [local.alice, local.chief]) {
        const replies = await eighteen(who.request, projectId, uploadId);
        for (const [name, reply] of Object.entries(replies))
          expect(reply.status, `${who.id} ${name}`).toBe(404);
      }
    } finally {
      await local.close();
    }
  });
});

describe("没有免鉴权的机器入口（规格 PD-05）", () => {
  it("未登录打十八条一律 401：来源写回环地址、带 X-Forwarded-For: 127.0.0.1 也是 401", async () => {
    const { projectId, uploadId } = await docsFixture(stage, "guards-anon");
    const anonymous = sender(stage.app.app);
    for (const headers of [
      {},
      { "x-forwarded-for": "127.0.0.1" },
      {
        "x-forwarded-for": "127.0.0.1",
        "x-real-ip": "127.0.0.1",
        origin: "http://127.0.0.1:4261",
      },
    ]) {
      const send: Send = (path, init = {}) =>
        anonymous(path, { ...init, headers: { ...headers, ...init.headers } });
      const replies = await eighteen(send, projectId, uploadId);
      for (const [name, reply] of Object.entries(replies)) {
        expect(reply.status, `${JSON.stringify(headers)} ${name}`).toBe(401);
        expect(reply.error?.code, name).toBe("auth_required");
      }
    }
  });
});
