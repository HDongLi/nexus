import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COMPAT,
  JOBS,
  SLUG,
  eventCount,
  jobRows,
  sessionRows,
  stageDataJobs,
  type DataJobsStage,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase, dumpWarnings, type Reply } from "./testing/kit.ts";

/**
 * 访问闸、看不见、形状不合、来源校验（规格 DJ-02、DJ-04、DJ-06、DJ-22、DJ-58、DJ-59、DJ-67；设计 09「权限」「认证两边」）。
 * 兼容面挂在 /api/datajobs 下，三道闸也挂在那里：没登录一律 401，看不见工程 403 auth_forbidden，别的来源的 Origin 403。
 */

let database: DatabaseHandle;
let stage: DataJobsStage;
const db = () => database.db;
const NONEXISTENT = "00000000-0000-4000-8000-00000000dead";
const strip = (body: unknown): string => JSON.stringify(body).replace(/"requestId":"[^"]*"/, "");
const HOST = { host: "127.0.0.1:4261" };

/** 十四条路由各打一次：cookie 和额外的头由调用方给。 */
function allRoutes(
  send: (path: string, init?: Record<string, unknown>) => Promise<Reply>,
): Promise<Reply>[] {
  return [
    send(JOBS.list(stage.projectId)),
    send(JOBS.job(NONEXISTENT)),
    send(JOBS.download(NONEXISTENT)),
    send(JOBS.cancel(NONEXISTENT), { method: "POST" }),
    send(JOBS.retry(NONEXISTENT), { method: "POST" }),
    send(`${COMPAT.base}?app=${SLUG}`, { method: "POST", bytes: "x" }),
    send(COMPAT.export, { method: "POST" }),
    send(COMPAT.download(1)),
    send(COMPAT.begin, { method: "POST" }),
    send(`${COMPAT.chunk}?sid=abc`),
    send(`${COMPAT.chunk}?sid=abc&offset=0`, { method: "POST", bytes: "x" }),
    send(`${COMPAT.finish}?sid=abc`, { method: "POST" }),
    send(`${COMPAT.abort}?sid=abc`, { method: "POST" }),
    send(COMPAT.base),
  ];
}
const byAlice = (path: string, init: Record<string, unknown> = {}): Promise<Reply> =>
  stage.alice.request(path, init as never);

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDataJobs(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("未登录一律 401（规格 DJ-06、DJ-67）", () => {
  it("十四条路由不带 cookie 都是 401 auth_required；来源是回环、私网、X-Forwarded-For 写回环也一样；参考工程调用数是 0", async () => {
    const before = stage.project.calls.length;
    for (const headers of [
      HOST,
      { host: "10.0.0.9", origin: "http://10.0.0.9" },
      { host: "127.0.0.1:4261", "x-forwarded-for": "127.0.0.1", "x-forwarded-proto": "http" },
    ]) {
      const anonymous = (path: string, init: Record<string, unknown> = {}): Promise<Reply> => {
        const request: RequestInit = { method: (init.method as string) ?? "GET", headers };
        if (init.bytes !== undefined) request.body = init.bytes as Uint8Array;
        return Promise.resolve(stage.app.app.request(path, request)).then(async (res) => ({
          status: res.status,
          headers: res.headers,
          body: await res.json().catch(() => undefined),
          error: undefined,
          setCookies: [],
          requestId: "",
        }));
      };
      for (const reply of await Promise.all(allRoutes(anonymous))) {
        expect(reply.status, `headers ${JSON.stringify(headers)}`).toBe(401);
        expect((reply.body as { error?: { code?: string } }).error?.code).toBe("auth_required");
      }
    }
    expect(stage.project.calls).toHaveLength(before);
    expect(await jobRows(db())).toHaveLength(0);
  });

  it("只带 Authorization 不带 cookie：401（I-21）；别的来源的 Origin 发收件、导出、开会话、追加、收口、放弃：403 csrf_origin_mismatch；读方法不查", async () => {
    const bearer = await stage.app.app.request(COMPAT.base, {
      headers: { ...HOST, authorization: `Bearer ${stage.alice.cookie.split("=")[1] ?? ""}` },
    });
    expect(bearer.status).toBe(401);
    const evil = { origin: "https://evil.example" };
    const upload = await stage.alice.upload({ app: SLUG }, "x", evil);
    expect(upload.status).toBe(403);
    expect(upload.error?.code).toBe("csrf_origin_mismatch");
    expect((await stage.alice.exportJob({ app: SLUG }, { a: 1 }, evil)).error?.code).toBe(
      "csrf_origin_mismatch",
    );
    expect((await stage.alice.begin({ app: SLUG }, evil)).status).toBe(403);
    expect((await stage.alice.append("abc", 0, "x", evil)).status).toBe(403);
    expect((await stage.alice.finish("abc", undefined, evil)).status).toBe(403);
    expect((await stage.alice.abortSession("abc", evil)).status).toBe(403);
    expect((await stage.alice.compatList()).status).toBe(200);
    expect(await jobRows(db())).toHaveLength(0);
    expect(await sessionRows(db())).toHaveLength(0);
  });
});

describe("看不见的人（规格 DJ-04、DJ-22、DJ-58、DJ-59）", () => {
  it("同组的乙给甲的工程收件、导出、开会话都成；不同组的丙：兼容面 403 auth_forbidden、页面族 404；不存在的工程兼容面 404", async () => {
    expect((await stage.bob.upload({ app: SLUG, filename: "b.pdf" }, "from-bob")).status).toBe(200);
    expect((await stage.bob.exportJob({ app: SLUG })).status).toBe(200);
    expect(await stage.bob.begin({ app: SLUG })).toMatchObject({
      status: 200,
      body: { ok: true, offset: 0 },
    });
    const forbidden = await stage.carol.upload({ app: SLUG }, "x");
    expect(forbidden.status).toBe(403);
    expect(forbidden.error?.code).toBe("auth_forbidden");
    expect((await stage.carol.exportJob({ app: SLUG })).status).toBe(403);
    expect((await stage.carol.begin({ app: SLUG })).status).toBe(403);
    expect((await stage.carol.compatList("?app=no-such-app")).status).toBe(404);
    await stage.tick();
    const job = (await jobRows(db())).find((row) => row.kind === "ingest");
    expect(job).toBeDefined();
    if (job === undefined) return;
    const hidden = await stage.carol.request(JOBS.job(job.id));
    expect(hidden.status).toBe(404);
    expect(strip(hidden.body)).toBe(strip((await stage.carol.request(JOBS.job(NONEXISTENT))).body));
    for (const path of [JOBS.list(stage.projectId), JOBS.download(job.id)])
      expect((await stage.carol.request(path)).status).toBe(404);
    for (const path of [JOBS.cancel(job.id), JOBS.retry(job.id)])
      expect((await stage.carol.request(path, { method: "POST" })).status).toBe(404);
    expect((await stage.carol.compatDownload(Number(job.seq))).status).toBe(403);
    // 甲的页面清单里有；乙（同组）的兼容面清单里有；丙的没有；管理员全量。
    expect(JSON.stringify((await stage.alice.request(JOBS.list(stage.projectId))).body)).toContain(
      "b.pdf",
    );
    expect(JSON.stringify((await stage.bob.compatList("?app=" + SLUG)).body)).toContain("b.pdf");
    expect(JSON.stringify((await stage.carol.compatList()).body)).not.toContain("b.pdf");
    expect(JSON.stringify((await stage.chief.compatList()).body)).toContain("b.pdf");
  }, 30_000);

  it("可见性判定换成恒假的桩：非管理员的十三条读写路由不是 404 就是 403，清单一条都不放行（规格 DJ-59）", async () => {
    // 恒假：管理员也只按「创建者是谁也不是的一个编号、组是空集」过滤（创建者那栏是 uuid，空串会被库拒绝），什么都匹配不上。
    const nobody = randomUUID();
    const blind = await stageDataJobs(db(), {
      canSee: () => ({ kind: "filtered", creatorId: nobody, groupIds: [] }),
    });
    try {
      const send = (path: string, init?: Record<string, unknown>): Promise<Reply> =>
        blind.alice.request(path, init as never);
      // 前十三条（清单除外）：不是 404 就是 403。兼容面不指定工程的清单是「只回看得见的」（规格 DJ-22）：看得见的工程一个也没有，回空。
      for (const reply of await Promise.all(allRoutes(send).slice(0, 13))) {
        expect(
          [403, 404],
          `${String(reply.status)} ${JSON.stringify(reply.body)}\n${dumpWarnings(blind.app)}`,
        ).toContain(reply.status);
      }
      expect(await blind.alice.compatList()).toMatchObject({ status: 200, body: { jobs: [] } });
      expect((await blind.alice.compatList("?app=" + SLUG)).status).toBe(403);
      expect((await blind.alice.request(JOBS.list(stage.projectId))).status).toBe(404);
    } finally {
      await blind.close();
    }
  }, 30_000);
});

describe("形状不合（规格 DJ-02、DJ-65）", () => {
  it("页面一族：limit 是 -1、201、abc，dataJobId 不是 UUID 各回 400 invalid_request；查询串多一个键 400；工单数、事件数不变", async () => {
    const jobsBefore = (await jobRows(db())).length;
    const eventsBefore = await eventCount(db());
    for (const query of ["?limit=-1", "?limit=201", "?limit=abc", "?limit=1&extra=1"])
      expect((await byAlice(`${JOBS.list(stage.projectId)}${query}`)).status, query).toBe(400);
    for (const id of ["abc", "12", "00000000-0000-4000-8000-00000000zzzz"]) {
      expect((await byAlice(JOBS.job(id))).status).toBe(400);
      expect((await byAlice(JOBS.cancel(id), { method: "POST" })).status).toBe(400);
    }
    expect((await jobRows(db())).length).toBe(jobsBefore);
    expect(await eventCount(db())).toBe(eventsBefore);
    expect((await byAlice(`${JOBS.list(stage.projectId)}?limit=0`)).status).toBe(200);
    expect((await byAlice(`${JOBS.list(stage.projectId)}?limit=200`)).status).toBe(200);
  });

  it("兼容面：offset 缺了或不是非负整数 400；size 不是非负整数 400；limit 不是整数 400；app、sid 没给 404；job 不是整数 404", async () => {
    const a = stage.alice;
    // offset 是必给：追加一片不带它（式子拦，先于会话的查找）400；探测只认 sid，不带 offset 的 GET 不是追加。
    expect(
      (await a.request(`${COMPAT.chunk}?sid=abc`, { method: "POST", bytes: "x" })).status,
    ).toBe(400);
    expect(
      (await a.request(`${COMPAT.chunk}?sid=abc&offset=1.5`, { method: "POST", bytes: "x" }))
        .status,
    ).toBe(400);
    expect((await a.append("abc", -1, "x")).status).toBe(400);
    expect(
      (await a.request(`${COMPAT.begin}?app=${SLUG}&size=-5`, { method: "POST" })).status,
    ).toBe(400);
    expect(
      (await a.request(`${COMPAT.begin}?app=${SLUG}&size=1.5`, { method: "POST" })).status,
    ).toBe(400);
    expect((await a.request(`${COMPAT.finish}?sid=abc&size=-1`, { method: "POST" })).status).toBe(
      400,
    );
    expect((await a.compatList("?limit=abc")).status).toBe(400);
    expect((await a.request(`${COMPAT.base}/abc/download`)).status).toBe(404);
    expect((await a.upload({}, "x")).status).toBe(404);
    expect((await a.probe("")).status).toBe(404);
    expect((await a.request(COMPAT.chunk)).status).toBe(404);
    expect((await a.abortSession("")).status).toBe(404);
    expect((await a.exportJob({})).status).toBe(404);
    expect(await sessionRows(db())).toHaveLength(1);
  });

  it("整包上传收到表单：400 invalid_request，不开单（契约 C001：原始字节，不是表单）", async () => {
    const boundary = "----x";
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.pdf"\r\n\r\nx\r\n--${boundary}--\r\n`;
    const jobsBefore = (await jobRows(db())).length;
    const reply = await stage.alice.upload({ app: SLUG }, body, {
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    });
    expect(reply.status).toBe(400);
    expect(reply.error?.code).toBe("invalid_request");
    expect((await jobRows(db())).length).toBe(jobsBefore);
  });
});
