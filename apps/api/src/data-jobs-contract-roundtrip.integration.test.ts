import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Shape,
  ENTRY,
  deviations,
  PROJECT_CALL,
  ROUTES,
} from "./testing/data-jobs-contract-shape.ts";
import {
  COMPAT,
  fetchFile,
  jobRows,
  stageDataJobs,
  type DataJobsStage,
  type JobRow,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase, type Reply } from "./testing/kit.ts";

/**
 * 兼容面的对拍（规格 DJ-64、DJ-68、DJ-69、DJ-72、DJ-74；设计 09「验证」，2026-12-03 T-0089）：
 * 两边各写一份「外部契约（兼容）」那两张表——照规格抄的那份在 data-jobs-contract-shape.ts，平台的实际请求和回应拿去对；对不上就一条条列出来。
 * 参考工程是仓里按契约独立写的那一个（只认两个请求头）。这一片的上限设 1 KiB，好验 413。
 * 每条路由的每种失败在 data-jobs-contract-failures.integration.test.ts（这个文件不超 400 行拆出去的）。
 */

/** 对一份形状，对不上就让这条用例红、把对不上的那几条列出来。 */
const matches = (shape: Shape, actual: unknown, label: string): void =>
  expect(deviations(shape, actual, label), label).toEqual([]);

/** 失败体是平台统一的形状：error 里 code、message、requestId 三样都是字符串。 */
const failureBody = (reply: Pick<Reply, "error">, label: string): void => {
  const error = reply.error;
  expect(error, label).toBeDefined();
  expect(typeof error?.code, `${label} code`).toBe("string");
  expect(typeof error?.message, `${label} message`).toBe("string");
  expect(typeof error?.requestId, `${label} requestId`).toBe("string");
};

const KIB = 1024;
let database: DatabaseHandle;
let stage: DataJobsStage;
const latest = async (): Promise<JobRow> => {
  const row = (await jobRows(db())).at(-1);
  if (row === undefined) throw new Error("没有工单");
  return row;
};
const db = () => database.db;
const entriesOf = async (): Promise<Array<Record<string, unknown>>> =>
  (
    (await stage.alice.compatList("?app=demo-app")).body as {
      jobs: Array<Record<string, unknown>>;
    }
  ).jobs;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDataJobs(database.db, { tuning: { chunkMaxBytes: KIB } });
  const serverId = await stage.server("app-host");
  await stage.deployed(stage.projectId, serverId, stage.project.port);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("整包、导出、分片三个全流程，逐项对表（规格 DJ-64、DJ-68、DJ-69、DJ-72）", () => {
  it("整包上传 → 派出 → 清单：成功体的形状逐项对表；参考工程收到的导入请求与表逐项相等", async () => {
    // 整包上传照真实的请求带 Content-Length（申报的长度）：兼容面清单里 progress.total 是它。
    const upload = await stage.alice.upload({ app: "demo-app", filename: "whole.bin" }, "hello", {
      headers: { "content-length": "5" },
    });
    expect(upload.status, JSON.stringify(upload.body)).toBe(200);
    matches(ROUTES.create.ok, upload.body, "整包上传");
    await stage.drain();
    const call = stage.project.calls.at(-1);
    expect(call?.method).toBe(PROJECT_CALL.ingest.method);
    expect(call?.path).toBe(PROJECT_CALL.ingest.path);
    matches(PROJECT_CALL.ingest.headers, call?.headers, "导入请求头");
    matches(PROJECT_CALL.ingest.body, call?.body, "导入请求体");
    expect(Object.keys(call?.body ?? {}).sort()).toEqual(["filename", "staged_path"]);
    expect(call?.staged?.toString()).toBe("hello");
    const list = await stage.alice.compatList("?app=demo-app");
    expect(list.status).toBe(200);
    matches(ROUTES.list.ok, list.body, "清单");
    const entry = (list.body as { jobs: Array<Record<string, unknown>> }).jobs[0];
    matches(ENTRY, entry, "清单条目");
    expect(entry).toMatchObject({
      id: (upload.body as { job: number }).job,
      app: "demo-app",
      filename: "whole.bin",
      kind: "ingest",
      status: "done",
      error: "",
      note: "",
    });
    expect(entry?.progress).toEqual({ phase: "done", done: 5, total: 5 });
    expect(String(entry?.ts)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);
  }, 30_000);

  it("请求导出 → 派出 → 取件：成功体对表；参考工程收到两个平台键加业务参数；取件 200 全量、206 一段；清单里是 ready", async () => {
    const exported = await stage.alice.exportJob(
      { app: "demo-app", filename: "成品.zip" },
      { ids: [7, 8], format: "csv" },
    );
    expect(exported.status).toBe(200);
    matches(ROUTES.export.ok, exported.body, "请求导出");
    const job = Number((exported.body as { job: number }).job);
    await stage.drain();
    const call = stage.project.calls.at(-1);
    expect(call?.method).toBe(PROJECT_CALL.export.method);
    expect(call?.path).toBe(PROJECT_CALL.export.path);
    matches(PROJECT_CALL.export.headers, call?.headers, "导出请求头");
    matches(PROJECT_CALL.export.body, call?.body, "导出请求体");
    expect(call?.body).toEqual({
      out_path: `/srv/apps/${stage.projectId}/data-jobs/${(await latest()).id}/成品.zip`,
      filename: "成品.zip",
      ids: [7, 8],
      format: "csv",
    });
    const whole = await fetchFile(stage.app.app, COMPAT.download(job), {
      cookie: stage.alice.cookie,
    });
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("application/octet-stream");
    expect(whole.text).toHaveLength(1024);
    const part = await fetchFile(stage.app.app, COMPAT.download(job), {
      cookie: stage.alice.cookie,
      headers: { range: "bytes=0-9" },
    });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 0-9/1024");
    expect(part.text).toHaveLength(10);
    const entry = (await entriesOf()).find((item) => item.id === job);
    matches(ENTRY, entry, "导出的清单条目");
    expect(entry).toMatchObject({
      kind: "export",
      status: "done",
      progress: { phase: "ready", done: 1024, total: 1024 },
    });
  }, 30_000);

  it("分片全流程：开会话、探测、追加两片、错偏移 409 后回探续传、收口、探测 404；放弃一条：探测 404", async () => {
    const begun = await stage.alice.begin({ app: "demo-app", filename: "part.bin", size: 8 });
    expect(begun.status).toBe(200);
    matches(ROUTES.begin.ok, begun.body, "开会话");
    const sid = (begun.body as { sid: string }).sid;
    expect(await stage.alice.probe(sid)).toMatchObject({
      status: 200,
      body: { ok: true, size: 0 },
    });
    matches(ROUTES.probe.ok, (await stage.alice.probe(sid)).body, "探测");
    const first = await stage.alice.append(sid, 0, "abcd");
    matches(ROUTES.append.ok, first.body, "追加");
    expect(first.body).toEqual({ ok: true, size: 4 });
    const lost = await stage.alice.append(sid, 0, "efgh");
    expect(lost.status).toBe(409);
    failureBody(lost, "错偏移");
    const probed = await stage.alice.probe(sid);
    expect(probed.body).toEqual({ ok: true, size: 4 });
    matches(ROUTES.append.ok, (await stage.alice.append(sid, 4, "efgh")).body, "回探后续传");
    const finished = await stage.alice.finish(sid);
    expect(finished.status, JSON.stringify(finished.body)).toBe(200);
    matches(ROUTES.finish.ok, finished.body, "收口");
    expect((await stage.alice.probe(sid)).status).toBe(404);
    const abortable = await stage.alice.begin({ app: "demo-app" });
    const sid2 = (abortable.body as { sid: string }).sid;
    await stage.alice.append(sid2, 0, "x");
    const aborted = await stage.alice.abortSession(sid2);
    matches(ROUTES.abort.ok, aborted.body, "放弃");
    expect((await stage.alice.probe(sid2)).status).toBe(404);
    await stage.drain();
  }, 30_000);
});

describe("对拍自己是灵的（规格 DJ-74）", () => {
  it("平台请求里一个请求头的名字改了：对不上；九条里一条成功回应的键名改了、少了一个键：对不上；照表写的对得上", () => {
    const call = {
      method: "POST",
      path: "/api/ingest",
      headers: {
        "x-nexus-user": "nexus-queue",
        "x-nexus-roles": "admin",
        "content-type": "application/json",
      },
      body: { staged_path: "/x", filename: "a.bin" },
    };
    expect(deviations(PROJECT_CALL.ingest, call, "请求")).toEqual([
      "请求.headers.x-nexus-role：缺了这个键",
    ]);
    const reply = { ok: true, jobNumber: 1, size: 3 };
    expect(deviations(ROUTES.create.ok, reply, "回应")).toEqual(["回应.job：缺了这个键"]);
    expect(deviations(ROUTES.create.ok, { ok: true, job: 1 }, "回应")).toEqual([
      "回应.size：缺了这个键",
    ]);
    expect(
      deviations(ROUTES.create.ok, { ok: true, job: 1, size: 3, extra: "可以有" }, "回应"),
    ).toEqual([]);
    expect(
      deviations(
        ENTRY,
        {
          id: 1,
          ts: "2026-12-03 10:00:00",
          app: "a",
          filename: "f",
          kind: "ingest",
          size: 1,
          status: "paused",
          progress: { phase: "done", done: 1, total: 1 },
          error: "",
          note: "",
        },
        "条目",
      ),
    ).toEqual(['条目.status："paused" 不在 queued|running|done|failed|canceled 里']);
  });
});
