import type { DatabaseHandle } from "@nexus/db";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  dataJobsEvents,
  jobRow,
  jobRows,
  stageDataJobs,
  type DataJobsStage,
  type JobRow,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 取消与重试（规格 DJ-36 到 DJ-42；设计 09「取消与重试」，2026-12-03 T-0089）。
 * 每次改状态都是一条带条件的更新：对不上现状回 409。取消在跑的：409，不做协作式取消。
 */

const OK = { status: 200 };
const NONEXISTENT = "00000000-0000-4000-8000-00000000dead";
let database: DatabaseHandle;
let stage: DataJobsStage;
const db = () => database.db;
const stagingFile = (row: JobRow): string => join(stage.stagingRoot, "jobs", row.id, row.filename);
const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );
const latest = async (): Promise<JobRow> => {
  const row = (await jobRows(db())).at(-1);
  if (row === undefined) throw new Error("没有工单");
  return row;
};
const strip = (body: unknown): string => JSON.stringify(body).replace(/"requestId":"[^"]*"/, "");
const cancel = (row: JobRow, who: "alice" | "bob" | "carol" = "alice") =>
  stage[who].request(`/api/v1/data-jobs/${row.id}/cancel`, { method: "POST" });
const retry = (row: JobRow, who: "alice" | "carol" = "alice") =>
  stage[who].request(`/api/v1/data-jobs/${row.id}/retry`, { method: "POST" });
/** 开一条排队的导出工单（直接调模块的用例），回表里的那一行。 */
async function newExport(): Promise<JobRow> {
  const row = await stage.app.dataJobs.service.enqueue(
    {
      projectId: stage.projectId,
      kind: "export",
      filename: "export.zip",
      params: {},
      createdById: stage.alice.id,
    },
    undefined,
    stage.alice.id,
  );
  const read = await jobRow(db(), row.id);
  if (read === undefined) throw new Error("工单开出来了却读不回来");
  return read;
}

/** 整包传一个小文件并等它收场（参考工程按当时的预设回应）。 */
async function uploadAndSettle(bytes: string, filename: string): Promise<JobRow> {
  const reply = await stage.alice.upload({ app: "demo-app", filename }, bytes);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  await stage.tick();
  return latest();
}

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDataJobs(database.db);
  const serverId = await stage.server("app-host");
  await stage.deployed(stage.projectId, serverId, stage.project.port);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

// 每条用例开头把上一条留下的排队派完：每条用例数的「参考工程被调了几次」只算自己的。
beforeEach(async () => {
  await stage.drain();
});

describe("取消（规格 DJ-36、DJ-37、DJ-38）", () => {
  it("取消一条排队：读表已取消，暂存里没有它的文件，拨三轮参考工程的调用数是 0，事件一条带 actorId", async () => {
    const calls = stage.project.calls.length;
    const reply = await stage.alice.upload({ app: "demo-app", filename: "queued.bin" }, "payload");
    expect(reply.status).toBe(200);
    const row = await latest();
    expect(row.status).toBe("queued");
    expect(await exists(stagingFile(row))).toBe(true);
    const canceled = await cancel(row);
    expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
    expect(
      (canceled.body as { dataJob: { id: string; status: string; reason: string } }).dataJob,
    ).toMatchObject({
      id: row.id,
      status: "canceled",
      reason: "",
    });
    expect(await jobRow(db(), row.id)).toMatchObject({
      status: "canceled",
      last_actor_id: stage.alice.id,
    });
    expect(await exists(stagingFile(row))).toBe(false);
    for (let round = 0; round < 3; round += 1) await stage.tick();
    expect(stage.project.calls).toHaveLength(calls);
    const events = await dataJobsEvents(db(), row.id);
    expect(events.map((event) => event.type)).toEqual([
      "data-jobs.job.queued",
      "data-jobs.job.canceled",
    ]);
    expect(events[1]?.payload).toEqual({
      dataJobId: row.id,
      projectId: stage.projectId,
      kind: "ingest",
      actorId: stage.alice.id,
    });
    expect(events[1]?.trace_id).toBe(canceled.requestId);
  }, 30_000);

  it("取消一条在跑的：409 data_jobs_not_cancellable，读表还是在跑，参考工程的那次调用没有被中止；它收场后再取消还是 409", async () => {
    stage.project.set("ingest", { status: 200, hang: true, hangTimeoutMs: 60_000 });
    try {
      const calls = stage.project.calls.length;
      const reply = await stage.alice.upload({ app: "demo-app" }, "busy");
      expect(reply.status).toBe(200);
      stage.fire();
      await waitFor("参考工程被调", () => stage.project.calls.length > calls);
      const row = await latest();
      expect(row.status).toBe("running");
      const refused = await cancel(row);
      expect(refused.status).toBe(409);
      expect(refused.error?.code).toBe("data_jobs_not_cancellable");
      expect(refused.error?.message).toContain("工程正在处理");
      expect(await jobRow(db(), row.id)).toMatchObject({ status: "running", reason: "" });
      // 放开时放掉了 1 次：那次调用一直挂着，没有被平台中止。
      expect(stage.project.release("ingest")).toBe(1);
      await stage.settle();
      expect(await jobRow(db(), row.id)).toMatchObject({ status: "done" });
      const again = await cancel(row);
      expect(again.status).toBe(409);
      expect(again.error?.code).toBe("data_jobs_not_cancellable");
      expect(again.error?.message).toContain("已经收场");
      expect(await jobRow(db(), row.id)).toMatchObject({ status: "done" });
    } finally {
      stage.project.set("ingest", OK);
    }
  }, 30_000);

  it("三种终态各取消一次：都是 409；取消一条已取消的也 409", async () => {
    stage.project.set("ingest", { status: 500, body: "nope" });
    const failed = await uploadAndSettle("x", "fails.bin");
    stage.project.set("ingest", OK);
    expect(failed.status, dumpWarnings(stage.app)).toBe("failed");
    const done = await uploadAndSettle("y", "fine.bin");
    expect(done.status).toBe("done");
    const open = await newExport();
    expect((await cancel(open)).status).toBe(200);
    for (const row of [failed, done, open]) {
      const reply = await cancel(row);
      expect(reply.status, row.status).toBe(409);
      expect(reply.error?.code).toBe("data_jobs_not_cancellable");
    }
  }, 30_000);
});

describe("重试（规格 DJ-39、DJ-40）", () => {
  it("资格：失败的导入、暂存在 200；暂存里的文件被删了 409 data_jobs_staging_gone；失败的导出 200；排队的、完成的、在跑的 409 data_jobs_not_retryable", async () => {
    stage.project.set("ingest", { status: 500, body: "nope" });
    const kept = await uploadAndSettle("keep", "retry-me.bin");
    const lost = await uploadAndSettle("lost", "lost.bin");
    stage.project.set("ingest", OK);
    expect(kept.status).toBe("failed");
    expect(await exists(stagingFile(kept))).toBe(true);
    expect(await exists(stagingFile(lost))).toBe(true);
    await rm(stagingFile(lost), { force: true });
    const gone = await retry(lost);
    expect(gone.status).toBe(409);
    expect(gone.error?.code).toBe("data_jobs_staging_gone");
    expect(gone.error?.message).toContain("重新上传");
    expect(await jobRow(db(), lost.id)).toMatchObject({ status: "failed", attempt: 1 });

    stage.project.set("export", { status: 500, body: "nope" });
    const failedExport = await newExport();
    await stage.tick();
    stage.project.set("export", OK);
    expect(await jobRow(db(), failedExport.id)).toMatchObject({ status: "failed" });
    expect(await retry(failedExport)).toMatchObject({
      status: 200,
      body: { dataJob: { status: "queued" } },
    });

    const queued = await newExport();
    const notYet = await retry(queued);
    expect(notYet.status).toBe(409);
    expect(notYet.error?.code).toBe("data_jobs_not_retryable");
    const done = await uploadAndSettle("z", "done.bin");
    expect((await retry(done)).status).toBe(409);

    stage.project.set("ingest", { status: 200, hang: true, hangTimeoutMs: 60_000 });
    try {
      const calls = stage.project.calls.length;
      expect((await stage.alice.upload({ app: "demo-app" }, "racing")).status).toBe(200);
      stage.fire();
      await waitFor("参考工程被调", () => stage.project.calls.length > calls);
      const running = await latest();
      expect((await retry(running)).status).toBe(409);
      stage.project.release("ingest");
      await stage.settle();
    } finally {
      stage.project.set("ingest", OK);
    }
    // 失败的导入重试：200，回到排队（下面一条用例接着验它做了什么）。
    expect((await retry(kept)).status).toBe(200);
    await stage.tick();
    expect(await jobRow(db(), kept.id)).toMatchObject({ status: "done" });
  }, 30_000);

  it("重试做了什么：读表排队、reason 空、attempt 是 2；事件一条带 actorId；下一拍参考工程又被调一次，请求体和第一次相同", async () => {
    stage.project.set("ingest", { status: 500, body: "nope" });
    const first = await uploadAndSettle("again", "twice.bin");
    stage.project.set("ingest", OK);
    const firstCall = stage.project.calls.at(-1);
    expect(firstCall?.body).toEqual({
      staged_path: `/srv/apps/${stage.projectId}/data-jobs/${first.id}/twice.bin`,
      filename: "twice.bin",
    });
    const eventsBefore = (await dataJobsEvents(db(), first.id)).length;
    const calls = stage.project.calls.length;
    const reply = await retry(first);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect((reply.body as { dataJob: { attempt: number } }).dataJob.attempt).toBe(2);
    const row = await jobRow(db(), first.id);
    expect(row).toMatchObject({
      status: "queued",
      reason: "",
      attempt: 2,
      last_actor_id: stage.alice.id,
      started_at: null,
      finished_at: null,
      server_name: "",
    });
    const events = await dataJobsEvents(db(), first.id);
    expect(events).toHaveLength(eventsBefore + 1);
    expect(events.at(-1)).toMatchObject({
      type: "data-jobs.job.queued",
      trace_id: reply.requestId,
      payload: { dataJobId: first.id, attempt: 2, actorId: stage.alice.id, filename: "twice.bin" },
    });
    await stage.tick();
    expect(stage.project.calls).toHaveLength(calls + 1);
    expect(stage.project.calls.at(-1)?.body).toEqual(firstCall?.body);
    expect(await jobRow(db(), first.id)).toMatchObject({ status: "done", attempt: 2 });
  }, 30_000);
});

describe("取消撞上派工、谁能取消和重试（规格 DJ-41、DJ-42）", () => {
  it("并发一个取消、一拍派工：五轮，每轮要么已取消且参考工程没被调，要么在跑或完成且取消回 409", async () => {
    for (let round = 0; round < 5; round += 1) {
      const reply = await stage.alice.upload(
        { app: "demo-app", filename: `race-${String(round)}.bin` },
        "r",
      );
      expect(reply.status).toBe(200);
      const row = await latest();
      const calls = stage.project.calls.length;
      const [, canceled] = await Promise.all([stage.tick(), cancel(row)]);
      const after = await jobRow(db(), row.id);
      if (after?.status === "canceled") {
        expect(canceled.status).toBe(200);
        expect(stage.project.calls).toHaveLength(calls);
      } else {
        expect(canceled.status, dumpWarnings(stage.app)).toBe(409);
        expect(["running", "done"]).toContain(after?.status);
      }
      await stage.settle();
      expect(["done", "canceled"]).toContain((await jobRow(db(), row.id))?.status);
    }
  }, 30_000);

  it("甲提的工单，同组的乙取消：200；不同组的丙取消、重试：404（和打不存在的编号同一个回应体）", async () => {
    const reply = await stage.alice.upload({ app: "demo-app", filename: "ours.bin" }, "o");
    expect(reply.status).toBe(200);
    const row = await latest();
    expect((await cancel(row, "bob")).status).toBe(200);
    const another = await newExport();
    const hidden = await cancel(another, "carol");
    expect(hidden.status).toBe(404);
    expect(strip(hidden.body)).toBe(
      strip(
        (await stage.carol.request(`/api/v1/data-jobs/${NONEXISTENT}/cancel`, { method: "POST" }))
          .body,
      ),
    );
    expect(strip((await retry(another, "carol")).body)).toBe(strip(hidden.body));
    expect(await jobRow(db(), another.id)).toMatchObject({ status: "queued", last_actor_id: null });
  });
});
