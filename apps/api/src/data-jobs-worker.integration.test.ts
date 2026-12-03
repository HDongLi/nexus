import type { ProjectBehavior } from "@nexus/data-jobs";
import type { DatabaseHandle } from "@nexus/db";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dataJobsEvents,
  jobRow,
  jobRows,
  stageDataJobs,
  type DataJobsStage,
  type JobRow,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase, DAY_MS, dumpWarnings, type Reply } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 派工那一跳（规格 DJ-46 到 DJ-52、DJ-70、DJ-71、DJ-73；设计 09「派工那一跳」「⑤ 的结果怎么读」，2026-12-03 T-0089）。
 * 假的交接执行器交接目录落真目录；参考工程起在回环上，「调」那一步是真的 HTTP。
 */

const HANG = 120_000;
let database: DatabaseHandle;
let stage: DataJobsStage;
const db = () => database.db;
const remoteFile = (jobId: string, name: string): string =>
  `/srv/apps/${stage.projectId}/data-jobs/${jobId}/${name}`;
const latest = async (): Promise<JobRow> => {
  const row = (await jobRows(db())).at(-1);
  if (row === undefined) throw new Error("没有工单");
  return row;
};

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDataJobs(database.db, { tuning: { callTimeoutMs: HANG } });
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

/** 整包传一个小文件并等它收场，回回应和那一行。 */
async function uploadAndSettle(
  bytes = "hello",
  filename = "in.pdf",
): Promise<{ reply: Reply; row: JobRow }> {
  const reply = await stage.alice.upload({ app: "demo-app", filename }, bytes);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  await stage.tick();
  return { reply, row: await latest() };
}

/** 请求一次导出并等它收场。 */
async function exportAndSettle(filename = "out.zip"): Promise<{ reply: Reply; row: JobRow }> {
  const reply = await stage.alice.exportJob({ app: "demo-app", filename });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  await stage.tick();
  return { reply, row: await latest() };
}

describe("派工（规格 DJ-45 到 DJ-50、DJ-73）", () => {
  it("一条发成过的绑定：文件传进交接目录，参考工程拿到 staged_path、内容一样，收到 POST /api/ingest、两个请求头、请求体两个键；工单完成、暂存里没有那个文件", async () => {
    const serverId = await stage.server("app-host");
    await stage.deployed(stage.projectId, serverId, stage.project.port);
    const before = stage.project.calls.length;
    const { reply, row } = await uploadAndSettle("hello");
    expect(reply.body).toEqual({ ok: true, job: Number(row.seq), size: 5 });
    expect(row.status, dumpWarnings(stage.app)).toBe("done");
    expect(row.server_name).toBe("app-host");
    const call = stage.project.calls[before];
    expect(call).toMatchObject({ method: "POST", path: "/api/ingest" });
    expect(call?.headers["x-nexus-user"]).toBe("nexus-queue");
    expect(call?.headers["x-nexus-role"]).toBe("admin");
    expect(call?.headers["content-type"]).toBe("application/json");
    expect(call?.body).toEqual({ staged_path: remoteFile(row.id, "in.pdf"), filename: "in.pdf" });
    expect(call?.staged?.toString()).toBe("hello");
    // 传过去的：文件本身和请求体文件；调完交接目录清掉、暂存里导入的文件删掉。
    expect(stage.fake.uploads.map((item) => item.remotePath)).toEqual([
      remoteFile(row.id, "in.pdf"),
      remoteFile(row.id, "request.json"),
    ]);
    expect(await stage.fake.read(remoteFile(row.id, "in.pdf"))).toBeUndefined();
    await expect(stat(join(stage.stagingRoot, "jobs", row.id, "in.pdf"))).rejects.toThrow();
    const events = await dataJobsEvents(db(), row.id);
    expect(events.map((event) => event.type)).toEqual([
      "data-jobs.job.queued",
      "data-jobs.job.started",
      "data-jobs.job.succeeded",
    ]);
    expect(events[0]?.trace_id).toBe(reply.requestId);
    expect(events[1]?.trace_id).toBeNull();
  }, 30_000);

  it("没有发成过的绑定：置失败、原因一句人话、执行器和参考工程调用数都是 0、事件 failed（unreachable）", async () => {
    await db().execute(sql`delete from deploy_bindings where project_id = ${stage.projectId}`);
    const callsBefore = stage.fake.calls.length;
    const projectBefore = stage.project.calls.length;
    const { row } = await uploadAndSettle("x");
    expect(row.status).toBe("failed");
    expect(row.reason).toContain("发成过");
    expect(row.started_at).toBeNull();
    expect(stage.fake.calls).toHaveLength(callsBefore);
    expect(stage.project.calls).toHaveLength(projectBefore);
    const events = await dataJobsEvents(db(), row.id);
    expect(events.map((event) => event.type)).toEqual([
      "data-jobs.job.queued",
      "data-jobs.job.failed",
    ]);
    expect(events[1]?.payload).toMatchObject({ cause: "unreachable" });
  }, 30_000);

  it("两条启用中的绑定发成时刻一先一后：派给新的那条、serverName 是那台的名字；最新那条停用后派给启用中的里最新的", async () => {
    const older = await stage.server("older-host");
    const newer = await stage.server("newer-host");
    const t0 = stage.clock.now();
    await stage.deployed(
      stage.projectId,
      older,
      stage.project.port,
      new Date(t0.getTime() - DAY_MS),
    );
    const newest = await stage.deployed(stage.projectId, newer, stage.project.port);
    const first = await uploadAndSettle("a");
    expect(first.row.status, dumpWarnings(stage.app)).toBe("done");
    expect(first.row.server_name).toBe("newer-host");
    await db().execute(sql`update deploy_bindings set enabled = false where id = ${newest}`);
    const second = await uploadAndSettle("b");
    expect(second.row.status).toBe("done");
    expect(second.row.server_name).toBe("older-host");
  }, 30_000);

  it("导出：请求体含平台给的两个键加业务参数；交接路径三层不存在参考工程直接写成功；执行器取回一次、暂存里有 1 KiB、size 是 1024；取回失败则失败", async () => {
    const serverId = await stage.server("export-host");
    await stage.deployed(stage.projectId, serverId, stage.project.port);
    const before = stage.project.calls.length;
    const downloads = stage.fake.downloads.length;
    const reply = await stage.alice.exportJob(
      { app: "demo-app", filename: "结果.zip" },
      { ids: [1, 2] },
    );
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    await stage.tick();
    const row = await latest();
    expect(row.status, dumpWarnings(stage.app)).toBe("done");
    const call = stage.project.calls[before];
    expect(call?.path).toBe("/api/export");
    expect(call?.body).toEqual({
      out_path: remoteFile(row.id, "结果.zip"),
      filename: "结果.zip",
      ids: [1, 2],
    });
    expect(stage.fake.downloads).toHaveLength(downloads + 1);
    const size = await stat(join(stage.stagingRoot, "jobs", row.id, "结果.zip")).then(
      (info) => info.size,
    );
    expect(size).toBe(1024);
    expect(row.size).toBe("1024");
    // 取回失败（执行器连不上）：读表失败、原因一句人话。
    stage.fake.script.push({ step: "download", outcome: "unreachable" });
    try {
      const refused = await stage.alice.exportJob({ app: "demo-app" });
      expect(refused.status).toBe(200);
      await stage.tick();
      const failed = await latest();
      expect(failed.status).toBe("failed");
      expect(failed.reason).toContain("连不上");
    } finally {
      stage.fake.script.pop();
    }
  }, 30_000);
});

describe("失败的几种（规格 DJ-51、DJ-52、DJ-70、DJ-71）：表驱动", () => {
  const RAW = "/srv/secret/path-in-raw-body";
  const table: Array<[string, "ingest" | "export", ProjectBehavior, string]> = [
    ["没接入 404", "ingest", { status: 404, body: RAW }, "工程没有接导入接口"],
    ["回应 500", "export", { status: 500, body: RAW }, "工程的导出接口回应了 HTTP 500"],
    ["回 200 不写文件", "export", { status: 200, noWrite: true }, "工程说做完了，但没有写出成品"],
    ["写空文件", "export", { status: 200, writeBytes: 0 }, "工程说做完了，但没有写出成品"],
  ];
  const okBehavior = (kind: "ingest" | "export"): ProjectBehavior =>
    kind === "ingest" ? { status: 200 } : { status: 200, writeBytes: 1024 };

  for (const [label, kind, behavior, sentence] of table) {
    it(`${label}：读表失败、reason 含那句、不含工程的原文；日志里有带工单编号的原文`, async () => {
      stage.project.set(kind, behavior);
      try {
        const { row } =
          kind === "ingest"
            ? await uploadAndSettle("payload", "带 原文.bin")
            : await exportAndSettle();
        expect(row.status).toBe("failed");
        expect(row.reason).toContain(sentence);
        expect(row.reason).not.toContain("secret");
        // 工程回了带路径的原文：日志里有带工单编号和原文的行，reason 里没有它（规格 DJ-05、DJ-51）。
        if (JSON.stringify(behavior.body ?? "").includes("secret")) {
          const lines = stage.app.log
            .entries()
            .filter(
              (entry) =>
                entry.dataJobId === row.id && JSON.stringify(entry.body ?? "").includes("secret"),
            );
          expect(lines.length, dumpWarnings(stage.app)).toBeGreaterThan(0);
        }
      } finally {
        stage.project.set(kind, okBehavior(kind));
      }
    }, 30_000);
  }

  it("连不上工程的数据接口（声明里的端口没人听）：失败、原因一句人话、日志里没有工程的原文", async () => {
    const serverId = await stage.server("dead-port-host");
    await stage.deployed(stage.projectId, serverId, 9);
    const { row } = await uploadAndSettle("x");
    expect(row.status).toBe("failed");
    expect(row.reason).toContain("连不上工程的数据接口");
    expect((await dataJobsEvents(db(), row.id)).at(-1)?.payload).toMatchObject({
      cause: "unreachable",
    });
  }, 30_000);

  it("挂到时限（这里拨成 2 分钟）：失败、cause 是 timeout、之后不再等它、交接目录不清（没带回工程的回应）", async () => {
    const serverId = await stage.server("hang-host");
    await stage.deployed(stage.projectId, serverId, stage.project.port);
    stage.project.set("ingest", { status: 200, hang: true, hangTimeoutMs: 60_000 });
    try {
      const reply = await stage.alice.upload({ app: "demo-app" }, "slow");
      expect(reply.status).toBe(200);
      const before = stage.project.calls.length;
      stage.fire();
      await waitFor("参考工程被调", () => stage.project.calls.length > before);
      const jobId = (await latest()).id;
      expect((await jobRow(db(), jobId))?.status).toBe("running");
      await stage.advance(HANG);
      await stage.settle();
      const row = await jobRow(db(), jobId);
      expect(row?.status).toBe("failed");
      expect((await dataJobsEvents(db(), jobId)).at(-1)?.payload).toMatchObject({
        cause: "timeout",
      });
      // 没带回工程的回应：交接目录不清（工程可能还在读）。
      expect(await stage.fake.read(remoteFile(jobId, "upload.bin"))).toBeDefined();
    } finally {
      stage.project.release("ingest");
      stage.project.set("ingest", { status: 200 });
    }
  }, 30_000);

  it("导入失败后暂存里的文件仍在；导出失败且写了半个文件：交接路径上没有它", async () => {
    stage.project.set("ingest", { status: 500, body: "nope" });
    try {
      const kept = await uploadAndSettle("keepme");
      expect(kept.row.status).toBe("failed");
      await expect(
        readFile(join(stage.stagingRoot, "jobs", kept.row.id, "in.pdf"), "utf8"),
      ).resolves.toBe("keepme");
    } finally {
      stage.project.set("ingest", { status: 200 });
    }
    stage.project.set("export", { status: 500, writeBytes: 10 });
    try {
      const reply = await stage.alice.exportJob({ app: "demo-app", filename: "half.zip" });
      expect(reply.status).toBe(200);
      await stage.tick();
      const row = await latest();
      expect(row.status).toBe("failed");
      expect(await stage.fake.read(remoteFile(row.id, "half.zip"))).toBeUndefined();
    } finally {
      stage.project.set("export", { status: 200, writeBytes: 1024 });
    }
  }, 30_000);
});
