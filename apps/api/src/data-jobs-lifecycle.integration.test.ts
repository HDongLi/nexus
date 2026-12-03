import type { DatabaseHandle } from "@nexus/db";
import { rm, stat, writeFile } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dataJobsEvents,
  jobRow,
  jobRows,
  seedJob,
  stageDataJobs,
  type DataJobsStage,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 启动对账、账本与暂存（规格 DJ-56、DJ-57；设计 09「启动对账」「清扫」，2026-12-03 T-0089）。
 * 启动对账的用例：先把这个应用的数据工单、发布、服务器、队列、会话收掉（相当于平台停了），直写表造现场，
 * 再在同一个库上装一个新应用（参考工程沿用——发成声明里的端口不变），听端口之前的对账就在装应用的时候发生。
 */

const HOUR = 3_600_000;
const MINUTE = 60_000;
const SETTLED = ["done", "failed", "canceled"];
let database: DatabaseHandle;
let stage: DataJobsStage;
let reborn: DataJobsStage | undefined;
const db = () => database.db;
const artifact = (id: string, filename: string): string =>
  join(stage.stagingRoot, "jobs", id, filename);
const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );
const settledCount = async (): Promise<number> =>
  (await jobRows(db())).filter((row) => SETTLED.includes(row.status)).length;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDataJobs(database.db);
  const serverId = await stage.server("app-host");
  await stage.deployed(stage.projectId, serverId, stage.project.port);
}, 60_000);

afterAll(async () => {
  await reborn?.close();
  await stage.close();
  await database.close();
});

describe("平台启动时对账（规格 DJ-56）", () => {
  it("直写表造在跑、收件中、排队、失败各一条：重建应用后分别是排队（原因含「重启」）、失败、排队、失败；被调的次序按入队先后；失败那条没有再调；事件两条", async () => {
    await stage.drain();
    await stage.stop();
    const at = stage.clock.now();
    const ago = (hours: number): Date => new Date(at.getTime() - hours * HOUR);
    const running = await seedJob(db(), {
      projectId: stage.projectId,
      status: "running",
      filename: "was-running.pdf",
      createdAt: ago(4),
      startedAt: ago(3),
      stagingRoot: stage.stagingRoot,
      fileBytes: 5,
    });
    const receiving = await seedJob(db(), {
      projectId: stage.projectId,
      status: "receiving",
      filename: "was-receiving.pdf",
      createdAt: ago(3),
      stagingRoot: stage.stagingRoot,
      fileBytes: 3,
    });
    const queued = await seedJob(db(), {
      projectId: stage.projectId,
      status: "queued",
      filename: "was-queued.pdf",
      createdAt: ago(2),
      stagingRoot: stage.stagingRoot,
      fileBytes: 2,
    });
    const failed = await seedJob(db(), {
      projectId: stage.projectId,
      status: "failed",
      reason: "旧原因",
      createdAt: ago(1),
      finishedAt: ago(1),
      stagingRoot: stage.stagingRoot,
      fileBytes: 1,
    });
    expect(await exists(artifact(receiving.id, "was-receiving.pdf"))).toBe(true);
    const eventsBefore = (await dataJobsEvents(db())).length;
    const calls = stage.project.calls.length;

    reborn = await stageDataJobs(db(), { project: stage.project, stagingRoot: stage.stagingRoot });
    expect(await jobRow(db(), running.id)).toMatchObject({
      status: "queued",
      reason: "平台重启，重新排队",
      started_at: null,
      finished_at: null,
      server_id: null,
      server_name: "",
    });
    expect(await jobRow(db(), receiving.id)).toMatchObject({
      status: "failed",
      reason: "平台重启时没收完",
    });
    expect(await exists(artifact(receiving.id, "was-receiving.pdf"))).toBe(false);
    expect(await jobRow(db(), queued.id)).toMatchObject({ status: "queued", reason: "" });
    expect(await jobRow(db(), failed.id)).toMatchObject({
      status: "failed",
      reason: "旧原因",
      attempt: 1,
    });
    const interrupted = (await dataJobsEvents(db())).slice(eventsBefore);
    expect(
      interrupted.map((event) => [
        event.type,
        event.source,
        event.subject,
        event.payload.outcome,
        event.trace_id,
      ]),
    ).toEqual([
      ["data-jobs.job.interrupted", "data-jobs", running.id, "requeued", null],
      ["data-jobs.job.interrupted", "data-jobs", receiving.id, "failed", null],
    ]);
    // 对完立刻叫醒的一拍：假定时器下由用例放。
    expect(stage.project.calls).toHaveLength(calls);
    await reborn.drain();
    const remote = (id: string, name: string): string =>
      `/srv/apps/${stage.projectId}/data-jobs/${id}/${name}`;
    expect(
      stage.project.calls
        .slice(calls)
        .map((call) => (call.body as { staged_path: string }).staged_path),
    ).toEqual([remote(running.id, "was-running.pdf"), remote(queued.id, "was-queued.pdf")]);
    expect(await jobRow(db(), running.id)).toMatchObject({ status: "done" });
    expect(await jobRow(db(), failed.id)).toMatchObject({ status: "failed", reason: "旧原因" });
  }, 60_000);
});

describe("账本与暂存（规格 DJ-57）", () => {
  it("500 条收场加一条 25 小时前的、暂存里放着文件：拨一轮清扫那条没了、文件没了，其余 500 条都在；再直写一条更新的收场、拨一轮：最旧的被挤掉；没有任何请求时拨一轮：清扫照跑", async () => {
    if (reborn === undefined) throw new Error("上一条用例没有装出新应用");
    // 上一条用例留下的三条收场先清掉：这一条数的是确切的条数。
    await db().execute(sql`delete from data_jobs`);
    expect(await settledCount()).toBe(0);
    const at = reborn.clock.now();
    const ago = (ms: number): Date => new Date(at.getTime() - ms);
    const old = await seedJob(db(), {
      projectId: stage.projectId,
      kind: "export",
      status: "done",
      filename: "old.zip",
      createdAt: ago(25 * HOUR),
      finishedAt: ago(25 * HOUR),
      stagingRoot: stage.stagingRoot,
      fileBytes: 3,
    });
    const kept: string[] = [];
    for (let index = 0; index < 500; index += 1) {
      const status = SETTLED[index % 3] ?? "done";
      const row = await seedJob(db(), {
        projectId: stage.projectId,
        status,
        filename: `kept-${String(index)}.zip`,
        createdAt: ago(HOUR - index),
        finishedAt: ago(HOUR - index),
        ...(index < 5 ? { stagingRoot: stage.stagingRoot, fileBytes: 2 } : {}),
      });
      kept.push(row.id);
    }
    expect(await settledCount()).toBe(501);
    expect(await reborn.app.dataJobs.service.sweepNow()).toEqual({ sessions: 0, jobs: 1 });
    expect(await jobRow(db(), old.id)).toBeUndefined();
    expect(await exists(artifact(old.id, "old.zip"))).toBe(false);
    expect(await settledCount()).toBe(500);
    for (const id of kept.slice(0, 5))
      expect(await exists(artifact(id, `kept-${String(kept.indexOf(id))}.zip`))).toBe(true);

    const newer = await seedJob(db(), {
      projectId: stage.projectId,
      status: "done",
      filename: "newer.zip",
      createdAt: at,
      finishedAt: at,
    });
    expect(await settledCount()).toBe(501);
    expect(await reborn.app.dataJobs.service.sweepNow()).toEqual({ sessions: 0, jobs: 1 });
    expect(await jobRow(db(), kept[0] ?? "")).toBeUndefined();
    expect(await jobRow(db(), kept[1] ?? "")).toBeDefined();
    expect(await jobRow(db(), newer.id)).toMatchObject({ status: "done" });
    expect(await settledCount()).toBe(500);

    // 没有任何请求：把表拨过一轮的间隔，清扫自己跑（60 分钟那一只到点）。
    const stale = await seedJob(db(), {
      projectId: stage.projectId,
      status: "failed",
      filename: "stale.zip",
      createdAt: ago(25 * HOUR),
      finishedAt: ago(25 * HOUR),
      stagingRoot: stage.stagingRoot,
      fileBytes: 1,
    });
    expect(await jobRow(db(), stale.id)).toBeDefined();
    await reborn.advance(60 * MINUTE);
    expect(await jobRow(db(), stale.id)).toBeUndefined();
    expect(await exists(artifact(stale.id, "stale.zip"))).toBe(false);
    expect(reborn.app.dataJobs.sweeper.state().scheduled).toBe(true);
  }, 120_000);
});

describe("平台自己的文件系统出错时的收场（2026-12-04 审查复核新出的问题 2）", () => {
  it("工单目录下平台要建子目录的位置上摆着一个文件：派工时工单失败、原因一句人话；日志里只有 code、syscall 和工单编号，没有暂存根下的路径", async () => {
    if (reborn === undefined) throw new Error("上面没有装出新应用");
    await reborn.drain();
    const upload = await reborn.alice.upload({ app: "demo-app", filename: "blocked.bin" }, "abc");
    expect(upload.status, JSON.stringify(upload.body)).toBe(200);
    const row = (await jobRows(db())).find((item) => item.filename === "blocked.bin");
    const id = row?.id ?? "";
    expect(await jobRow(db(), id)).toMatchObject({ status: "queued" });
    // 步骤 ④ 要在工单目录下建 .nexus/：那个位置上是个文件就建不出来（Windows、Linux 都一样）。
    const blocker = join(stage.stagingRoot, "jobs", id, ".nexus");
    await writeFile(blocker, "x");
    try {
      const calls = reborn.project.calls.length;
      await reborn.tick();
      const failed = await jobRow(db(), id);
      expect(failed).toMatchObject({ status: "failed", server_name: "app-host" });
      expect(failed?.reason).toContain("平台处理这条工单时自己的一步没有成");
      // 导入先送文件（③）、再建子目录（④）、才调工程（⑤）：工程那一步没走到。
      expect(reborn.project.calls).toHaveLength(calls);
      const logged = reborn.app.log
        .entries()
        .filter((entry) => entry.dataJobId === id && entry.level === 40);
      expect(logged.length).toBeGreaterThanOrEqual(1);
      expect(logged.at(-1)).toMatchObject({
        code: "EEXIST",
        syscall: "mkdir",
        cause: "unreachable",
      });
      for (const entry of reborn.app.log.entries())
        if (entry.dataJobId === id)
          expect(JSON.stringify(entry), String(entry.msg)).not.toContain(stage.stagingRoot);
    } finally {
      await rm(blocker, { force: true });
    }
  }, 30_000);
});
