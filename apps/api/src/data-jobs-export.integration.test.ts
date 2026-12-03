import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  jobRows,
  stageDataJobs,
  type DataJobsStage,
  type JobRow,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 请求导出（规格 DJ-26 到 DJ-28；设计 09「导出」，2026-12-03 T-0089）：先开单、不在请求里调工程；业务参数剥掉平台定的两个键；
 * 参数不合形的几种。
 */

let database: DatabaseHandle;
let stage: DataJobsStage;
const db = () => database.db;
const lastRow = async (): Promise<JobRow> => {
  const row = (await jobRows(db())).at(-1);
  if (row === undefined) throw new Error("没有工单");
  return row;
};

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

describe("请求导出（规格 DJ-26、DJ-27）", () => {
  it("请求后读表一条排队；参考工程此刻的调用数是 0；派工器下一拍才调它", async () => {
    const calls = stage.project.calls.length;
    const jobs = (await jobRows(db())).length;
    const reply = await stage.alice.exportJob({ app: "demo-app" });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const row = await lastRow();
    expect(reply.body).toEqual({ ok: true, job: Number(row.seq) });
    expect(row).toMatchObject({
      project_id: stage.projectId,
      kind: "export",
      filename: "export.zip",
      status: "queued",
      params: {},
      created_by_id: stage.alice.id,
    });
    expect(await jobRows(db())).toHaveLength(jobs + 1);
    expect(stage.project.calls).toHaveLength(calls);
    await stage.tick();
    expect(stage.project.calls).toHaveLength(calls + 1);
    expect(await lastRow()).toMatchObject({ status: "done" });
  }, 30_000);

  it("带 ids、out_path、filename：读表 params 恰是 { ids: [1, 2] }；参考工程收到的 out_path 是平台给的交接路径、filename 是查询串里的那个", async () => {
    const calls = stage.project.calls.length;
    const reply = await stage.alice.exportJob(
      { app: "demo-app", filename: "report.zip" },
      { ids: [1, 2], out_path: "/x", filename: "y" },
    );
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const row = await lastRow();
    expect(row.params).toEqual({ ids: [1, 2] });
    expect(row.filename).toBe("report.zip");
    await stage.tick();
    const call = stage.project.calls[calls];
    expect(call?.body).toEqual({
      out_path: `/srv/apps/${stage.projectId}/data-jobs/${row.id}/report.zip`,
      filename: "report.zip",
      ids: [1, 2],
    });
    expect(Object.keys(call?.body ?? {}).sort()).toEqual(["filename", "ids", "out_path"]);
    // 没给参数、没给文件名：params 是空对象，文件名用缺省的那个。
    expect((await stage.alice.exportJob({ app: "demo-app" })).status).toBe(200);
    await stage.tick();
    expect(await lastRow()).toMatchObject({ filename: "export.zip", params: {} });
    expect(stage.project.calls.at(-1)?.body).toEqual({
      out_path: `/srv/apps/${stage.projectId}/data-jobs/${(await lastRow()).id}/export.zip`,
      filename: "export.zip",
    });
  }, 30_000);
});

describe("参数不合形（规格 DJ-28）", () => {
  it("发一个数组、发一段不是 JSON 的文字、发 17 KiB 的对象：各 400 invalid_request，工单数不变", async () => {
    const jobs = (await jobRows(db())).length;
    const calls = stage.project.calls.length;
    const array = await stage.alice.exportJob({ app: "demo-app" }, [1, 2]);
    expect(array.status).toBe(400);
    expect(array.error?.code).toBe("invalid_request");
    const text = await stage.alice.request("/api/datajobs/export?app=demo-app", {
      method: "POST",
      bytes: "this is not json",
      headers: { "content-type": "application/json" },
    });
    expect(text.status).toBe(400);
    expect(text.error?.code).toBe("invalid_request");
    const big = await stage.alice.exportJob({ app: "demo-app" }, { blob: "x".repeat(17 * 1024) });
    expect(big.status).toBe(400);
    expect(big.error?.code).toBe("invalid_request");
    expect(big.error?.message).toContain("16384 字节");
    // 刚好 16 KiB 以内（含 JSON 的包装）可以通过。
    const edge = await stage.alice.exportJob(
      { app: "demo-app" },
      { blob: "x".repeat(16 * 1024 - 12) },
    );
    expect(edge.status, JSON.stringify(edge.body)).toBe(200);
    expect(await jobRows(db())).toHaveLength(jobs + 1);
    expect(stage.project.calls).toHaveLength(calls);
  });
});
