import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { bindingIdOf, releaseCount } from "./testing/deploy-tables.ts";
import { seedJob } from "./testing/data-jobs-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 在途的数据工单拦发布（发布规格 RL-35、RL-38；数据工单规格 DJ-76；设计 09「和别的模块」，2026-12-03 T-0089）。
 * 单独一个文件：deploy-preflight.integration.test.ts 贴着 400 行的线。发布模块只问数据工单模块一句只读查询，不读工单表；
 * 这里工单直写表造出来（不走接口），查询就是生产接线的那一句。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = () => database.db;
let serial = 0;
const fresh = (prefix: string): string => `${prefix}-${String((serial += 1))}`;

/** 甲建一个带声明的工程、管理员登记一台并绑上，回编号。 */
async function ready(prefix: string): Promise<{ projectId: string; bindingId: string }> {
  const projectId = await stage.alice.newProject(fresh(`${prefix}-proj`));
  await stage.pushFiles(projectId, { "nexus.deploy.json": declaration() });
  // 第二个参数给了才配连接档案和应用根目录（缺省那份），不给是「没配」的服务器——预检会多一句 unconfigured。
  const serverId = await stage.chief.server(fresh(`${prefix}-srv`), {});
  const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
  return { projectId, bindingId };
}
const settleJob = (id: string, status = "done"): Promise<unknown> =>
  db().execute(sql`update data_jobs set status = ${status} where id = ${id}`);
function reasonsOf(reply: Awaited<ReturnType<DeployStage["alice"]["preflight"]>>): string[] {
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return (reply.body as { preflight: { reasons: string[]; deployable: boolean } }).preflight
    .reasons;
}

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("在途的数据工单拦发布", () => {
  it("只读查询只数在跑的、按工程数：直写表造一条在跑、一条排队、一条收件中，它回「1」；都收场后回「0」；别的工程的不算", async () => {
    const { projectId } = await ready("dj-count");
    const other = await ready("dj-other");
    const running = await seedJob(db(), { projectId, status: "running", startedAt: new Date() });
    const queued = await seedJob(db(), { projectId, status: "queued" });
    const receiving = await seedJob(db(), { projectId, status: "receiving" });
    await seedJob(db(), { projectId: other.projectId, status: "running", startedAt: new Date() });
    expect(await stage.app.dataJobs.service.runningCount(projectId)).toBe(1);
    await settleJob(running.id);
    expect(await stage.app.dataJobs.service.runningCount(projectId)).toBe(0);
    await settleJob(queued.id, "failed");
    await settleJob(receiving.id, "canceled");
    expect(await stage.app.dataJobs.service.runningCount(projectId)).toBe(0);
  }, 30_000);

  it("data_job_in_flight：有在跑的工单时 reasons 恰含它、deployable 假；发起 409 data_job_in_flight、记录不多；排队和收件中的不拦；收场后预检又通过", async () => {
    const { projectId, bindingId } = await ready("dj-flight");
    const job = await seedJob(db(), { projectId, status: "running", startedAt: new Date() });
    const blocked = await stage.alice.preflight(bindingId);
    expect(reasonsOf(blocked)).toEqual(["data_job_in_flight"]);
    expect((blocked.body as { preflight: { deployable: boolean } }).preflight.deployable).toBe(
      false,
    );
    const before = await releaseCount(db());
    const reply = await stage.alice.release(bindingId);
    expect(reply.status).toBe(409);
    expect(reply.error?.code).toBe("data_job_in_flight");
    expect(reply.error?.message).toContain("数据工单");
    expect(await releaseCount(db())).toBe(before);
    // 排队的、收件中的不拦：没有派出去，改线上版本不打断它们。
    await settleJob(job.id, "queued");
    expect(reasonsOf(await stage.alice.preflight(bindingId))).toEqual([]);
    await settleJob(job.id, "receiving");
    expect(reasonsOf(await stage.alice.preflight(bindingId))).toEqual([]);
    await settleJob(job.id, "done");
    const fine = await stage.alice.preflight(bindingId);
    expect(reasonsOf(fine)).toEqual([]);
    expect((fine.body as { preflight: { deployable: boolean } }).preflight.deployable).toBe(true);
  }, 30_000);

  it("别的工程有在跑的工单，不拦这个工程", async () => {
    const mine = await ready("dj-mine");
    const theirs = await ready("dj-theirs");
    await seedJob(db(), { projectId: theirs.projectId, status: "running", startedAt: new Date() });
    expect(reasonsOf(await stage.alice.preflight(mine.bindingId))).toEqual([]);
  }, 30_000);
});
