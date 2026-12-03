import type { DatabaseHandle } from "@nexus/db";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROUTES } from "./testing/data-jobs-contract-shape.ts";
import {
  COMPAT,
  HOST,
  jobRows,
  stageDataJobs,
  type DataJobsStage,
  type JobRow,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase, type Reply } from "./testing/kit.ts";

/**
 * 兼容面每条路由的每种失败各打一次（规格 DJ-65；设计 09「验证」，2026-12-03 T-0089）：状态码照规格「外部契约（兼容）」的表，
 * 失败体都是平台统一的形状（旧契约里是散的，这是对外的唯一变化）。照规格抄的那份在 data-jobs-contract-shape.ts。
 * 从 data-jobs-contract-roundtrip.integration.test.ts 拆出来（那个文件不超 400 行）；这一片的上限设 1 KiB，好验 413。
 */

/** 失败体是平台统一的形状：error 里 code、message、requestId 三样都是字符串。 */
const failureBody = (reply: Pick<Reply, "error">, label: string): void => {
  const error = reply.error;
  expect(error, label).toBeDefined();
  expect(typeof error?.code, `${label} code`).toBe("string");
  expect(typeof error?.message, `${label} message`).toBe("string");
  expect(typeof error?.requestId, `${label} requestId`).toBe("string");
};

const KIB = 1024;
const NO_SID = "0123456789abcdef0123456789abcdef";
let database: DatabaseHandle;
let stage: DataJobsStage;
const db = () => database.db;
const latest = async (): Promise<JobRow> => {
  const row = (await jobRows(db())).at(-1);
  if (row === undefined) throw new Error("没有工单");
  return row;
};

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

/** 不带 cookie 打一条路由：验 401。 */
async function anonymous(
  path: string,
  init: { method?: string; bytes?: string } = {},
): Promise<Pick<Reply, "status" | "error">> {
  const headers: Record<string, string> = { host: HOST.host };
  if (init.bytes !== undefined) headers["content-type"] = "application/octet-stream";
  const res = await stage.app.app.request(path, {
    method: init.method ?? "GET",
    headers,
    ...(init.bytes === undefined ? {} : { body: init.bytes }),
  });
  const body = (await res.json().catch(() => undefined)) as { error?: Reply["error"] } | undefined;
  return { status: res.status, error: body?.error };
}

describe("每条路由的每种失败各打一次：状态码照表、失败体都是统一形状（规格 DJ-65）", () => {
  it("九条路由、表里的每一种状态码都打得到", async () => {
    const doneExport = await stage.alice.exportJob({ app: "demo-app", filename: "dl.zip" });
    const job = Number((doneExport.body as { job: number }).job);
    await stage.drain();
    const exportRow = await latest();
    const begun = await stage.alice.begin({ app: "demo-app" });
    expect(begun.status, JSON.stringify(begun.body)).toBe(200);
    const sid = (begun.body as { sid: string }).sid;
    const doneIngest = await stage.alice.upload(
      { app: "demo-app", filename: "not-export.bin" },
      "x",
    );
    await stage.drain();
    const ingestJob = Number((doneIngest.body as { job: number }).job);
    const base = COMPAT.base;
    const alice = stage.alice;
    const carol = stage.carol;
    const hits: Array<
      [keyof typeof ROUTES, number, () => Promise<Pick<Reply, "status" | "error">>]
    > = [
      [
        "create",
        400,
        () =>
          alice.request(`${base}?app=demo-app`, {
            method: "POST",
            bytes: "abc",
            headers: { "content-type": "application/octet-stream", "content-length": "10" },
          }),
      ],
      ["create", 401, () => anonymous(`${base}?app=demo-app`, { method: "POST", bytes: "x" })],
      ["create", 403, () => carol.upload({ app: "demo-app" }, "x")],
      ["create", 404, () => carol.upload({ app: "no-such-app" }, "x")],
      ["list", 400, () => alice.compatList("?limit=abc")],
      ["list", 401, () => anonymous(base)],
      ["list", 403, () => carol.compatList("?app=demo-app")],
      ["list", 404, () => alice.compatList("?app=no-such-app")],
      ["export", 400, () => alice.exportJob({ app: "demo-app" }, [1])],
      ["export", 401, () => anonymous(COMPAT.export, { method: "POST" })],
      ["export", 403, () => carol.exportJob({ app: "demo-app" })],
      ["export", 404, () => alice.exportJob({ app: "no-such-app" })],
      ["download", 400, () => alice.compatDownload(ingestJob)],
      ["download", 401, () => anonymous(COMPAT.download(job))],
      ["download", 403, () => carol.compatDownload(job)],
      ["download", 404, () => alice.compatDownload(job + 1000)],
      ["download", 416, () => alice.compatDownload(job, { range: "bytes=5000-" })],
      [
        "begin",
        400,
        () => alice.request(`${COMPAT.begin}?app=demo-app&size=-1`, { method: "POST" }),
      ],
      ["begin", 401, () => anonymous(`${COMPAT.begin}?app=demo-app`, { method: "POST" })],
      ["begin", 403, () => carol.begin({ app: "demo-app" })],
      ["begin", 404, () => carol.begin({ app: "no-such-app" })],
      ["probe", 400, () => alice.request(`${COMPAT.chunk}?sid=${sid}&extra=1`)],
      ["probe", 401, () => anonymous(`${COMPAT.chunk}?sid=${sid}`)],
      ["probe", 403, () => carol.probe(sid)],
      ["probe", 404, () => alice.probe(NO_SID)],
      [
        "append",
        400,
        () => alice.request(`${COMPAT.chunk}?sid=${sid}`, { method: "POST", bytes: "x" }),
      ],
      [
        "append",
        401,
        () => anonymous(`${COMPAT.chunk}?sid=${sid}&offset=0`, { method: "POST", bytes: "x" }),
      ],
      ["append", 403, () => carol.append(sid, 0, "x")],
      ["append", 404, () => alice.append(NO_SID, 0, "x")],
      [
        "append",
        409,
        async () => {
          await alice.append(sid, 0, "abc");
          return alice.append(sid, 0, "x");
        },
      ],
      ["append", 413, () => alice.append(sid, 3, new Uint8Array(KIB + 1))],
      ["finish", 400, () => alice.finish(sid, 99)],
      ["finish", 401, () => anonymous(`${COMPAT.finish}?sid=${sid}`, { method: "POST" })],
      ["finish", 403, () => carol.finish(sid)],
      ["finish", 404, () => alice.finish(NO_SID)],
      ["abort", 401, () => anonymous(`${COMPAT.abort}?sid=${sid}`, { method: "POST" })],
      ["abort", 403, () => carol.abortSession(sid)],
      ["abort", 404, () => alice.abortSession(NO_SID)],
    ];
    for (const [route, status, hit] of hits) {
      const reply = await hit();
      expect(reply.status, `${route} 期望 ${String(status)}`).toBe(status);
      expect(
        ROUTES[route].failures as readonly number[],
        `${route} ${String(status)} 在表里`,
      ).toContain(status);
      failureBody(reply, `${route} ${String(status)}`);
    }
    // 410：把暂存里的成品直接删掉。
    await rm(join(stage.stagingRoot, "jobs", exportRow.id, "dl.zip"), { force: true });
    const gone = await alice.compatDownload(job);
    expect(gone.status).toBe(410);
    failureBody(gone, "download 410");
    // 表里的每一种都打到过。
    const hitStatuses = new Set(hits.map(([route, status]) => `${route}:${String(status)}`));
    hitStatuses.add("download:410");
    for (const [route, spec] of Object.entries(ROUTES)) {
      for (const status of spec.failures) {
        expect(hitStatuses.has(`${route}:${String(status)}`), `${route} ${String(status)}`).toBe(
          true,
        );
      }
    }
    await alice.abortSession(sid);
  }, 60_000);
});
