import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  JOBS,
  jobRows,
  seedJob,
  stageDataJobs,
  type DataJobsStage,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { seedProject } from "./testing/projects.ts";

/**
 * 清单：只回看得见的、先滤后截、次序与条数、读只读库、编号与工程参数（规格 DJ-22 到 DJ-25、DJ-66；设计 09「清单」，2026-12-03 T-0089）。
 * 造得多条工单的用例直写表（seedJob）或直接调模块的 enqueue，不走接口——这里验的是读。
 */

interface Entry {
  id: number;
  app: string;
  filename: string;
  kind: string;
  status: string;
  ts: string;
}
const compatJobs = (body: unknown): Entry[] => (body as { jobs: Entry[] }).jobs;
const pageJobs = (body: unknown): Array<{ id: string; status: string }> =>
  (body as { dataJobs: Array<{ id: string; status: string }> }).dataJobs;

let database: DatabaseHandle;
let stage: DataJobsStage;
const db = () => database.db;
/** 第二个工程和它的主人（自己的组，和甲不同组）。 */
let dave: Awaited<ReturnType<DataJobsStage["person"]>>;
let davesProject = "";

/** 暂存盘的一张快照：相对路径加大小加修改时刻（验「读不改盘」，规格 DJ-25）。 */
async function snapshot(root: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const name of await readdir(join(root, prefix)).catch(() => [] as string[])) {
    const relative = join(prefix, name);
    const info = await stat(join(root, relative));
    if (info.isDirectory()) out.push(...(await snapshot(root, relative)));
    else out.push(`${relative}:${String(info.size)}:${String(info.mtimeMs)}`);
  }
  return out.sort();
}

/** 直写一批工单：前三条在途（排队、在跑、收件中），其余收场，按创建先后。 */
async function seedMany(projectId: string, root: string, settled: number): Promise<string[]> {
  const ids: string[] = [];
  const statuses = ["queued", "running", "receiving"];
  for (let index = 0; index < statuses.length + settled; index += 1) {
    const at = new Date(Date.UTC(2026, 10, 1, 0, 0, index));
    const status = statuses[index] ?? ["done", "failed", "canceled"][index % 3] ?? "done";
    const row = await seedJob(db(), {
      projectId,
      kind: index % 2 === 0 ? "ingest" : "export",
      status,
      filename: `f-${String(index)}.bin`,
      createdAt: at,
      finishedAt: status === "queued" || status === "running" || status === "receiving" ? null : at,
      stagingRoot: root,
      fileBytes: 4,
    });
    ids.push(row.id);
  }
  return ids;
}

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDataJobs(database.db);
  dave = await stage.person("dave");
  const group = randomUUID();
  const at = stage.clock.now().toISOString();
  await db().execute(
    sql`insert into identity_groups (id, name, created_at, updated_at) values (${group}, ${"list-team"}, ${at}, ${at})`,
  );
  await db().execute(
    sql`insert into identity_group_members (group_id, user_id) values (${group}, ${dave.id})`,
  );
  const seeded = await seedProject(
    db(),
    { slug: "daves-app", createdById: dave.id, displayName: "Dave 的工程" },
    stage.projectsRoot,
  );
  await db().execute(
    sql`insert into project_groups (project_id, group_id) values (${seeded.id}, ${group})`,
  );
  davesProject = seeded.id;
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("只回看得见的、先滤后截（规格 DJ-22、DJ-23）", () => {
  it("甲的清单只有甲的，丁的只有丁的，管理员的两个都有；甲指定丁的工程（兼容面）：403", async () => {
    expect((await stage.alice.upload({ app: "demo-app", filename: "mine.txt" }, "a")).status).toBe(
      200,
    );
    expect((await dave.upload({ app: "daves-app", filename: "daves.txt" }, "d")).status).toBe(200);
    const mine = compatJobs((await stage.alice.compatList()).body).map((entry) => entry.filename);
    expect(mine).toContain("mine.txt");
    expect(mine).not.toContain("daves.txt");
    const daves = compatJobs((await dave.compatList()).body).map((entry) => entry.filename);
    expect(daves).toContain("daves.txt");
    expect(daves).not.toContain("mine.txt");
    const all = compatJobs((await stage.chief.compatList()).body).map((entry) => entry.filename);
    expect(all).toContain("mine.txt");
    expect(all).toContain("daves.txt");
    expect(
      JSON.stringify((await stage.alice.request(JOBS.list(stage.projectId))).body),
    ).not.toContain("daves.txt");
    expect((await dave.request(JOBS.list(stage.projectId))).status).toBe(404);
    expect((await stage.alice.compatList("?app=daves-app")).status).toBe(403);
    expect((await stage.alice.exportJob({ app: "daves-app" })).status).toBe(403);
    expect((await stage.alice.begin({ app: "daves-app" })).status).toBe(403);
    // 丙（不在任何组、没有工程）：兼容面清单是空的，不是 403。
    expect(await stage.carol.compatList()).toMatchObject({ status: 200, body: { jobs: [] } });
  }, 30_000);

  it("甲的工程一条旧工单，丁的工程 100 条更新的：甲读兼容面清单（limit 缺省）他那条在；甲读页面族清单他那条在", async () => {
    for (let index = 0; index < 100; index += 1)
      await stage.app.dataJobs.service.enqueue(
        {
          projectId: davesProject,
          kind: "export",
          filename: `new-${String(index)}.zip`,
          params: {},
          createdById: dave.id,
        },
        undefined,
        dave.id,
      );
    const mine = compatJobs((await stage.alice.compatList()).body);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.filename).toBe("mine.txt");
    expect(mine[0]?.app).toBe("demo-app");
    // 丁自己的清单：默认 100 条，全是他的 100 条导出加他那条上传。
    expect(compatJobs((await dave.compatList()).body)).toHaveLength(100);
    const page = (await stage.alice.request(JOBS.list(stage.projectId))).body;
    expect(JSON.stringify(page)).toContain("mine.txt");
    expect(JSON.stringify(page)).not.toContain("new-0.zip");
    expect(pageJobs(page)).toHaveLength(1);
  }, 30_000);
});

describe("次序与条数（规格 DJ-24）", () => {
  let carolsProject = "";
  const ids: string[] = [];

  beforeAll(async () => {
    const seeded = await seedProject(
      db(),
      { slug: "carols-app", createdById: stage.carol.id },
      stage.projectsRoot,
    );
    carolsProject = seeded.id;
    ids.push(...(await seedMany(carolsProject, stage.stagingRoot, 117)));
  }, 60_000);

  it("120 条：兼容面缺省回 100 条、最旧的不在；limit=0、limit=-3 回空", async () => {
    const body = (await stage.carol.compatList("?app=carols-app")).body;
    const jobs = compatJobs(body);
    expect(jobs).toHaveLength(100);
    expect(jobs.map((entry) => entry.filename)).not.toContain("f-0.bin");
    expect(jobs.map((entry) => entry.filename)).not.toContain("f-19.bin");
    expect(jobs[0]?.filename).toBe("f-119.bin");
    // 新的在前：序号逐个递减。
    for (let index = 1; index < jobs.length; index += 1)
      expect(jobs[index]?.id ?? 0).toBeLessThan(jobs[index - 1]?.id ?? 0);
    expect(compatJobs((await stage.carol.compatList("?app=carols-app&limit=0")).body)).toEqual([]);
    expect(compatJobs((await stage.carol.compatList("?app=carols-app&limit=-3")).body)).toEqual([]);
    expect(compatJobs((await stage.carol.compatList("?app=carols-app&limit=7")).body)).toHaveLength(
      7,
    );
  });

  it("页面族：在途的全部加 50 条已收场，新的在前，没有重；limit 给到 200 回全部 120 条，给 0 只有在途的", async () => {
    const listed = pageJobs((await stage.carol.request(JOBS.list(carolsProject))).body);
    expect(listed).toHaveLength(53);
    expect(new Set(listed.map((job) => job.id)).size).toBe(53);
    const openIds = ids.slice(0, 3);
    expect(listed.slice(0, 3).map((job) => job.id)).toEqual(openIds);
    const settled = listed.slice(3);
    expect(
      settled.every(
        (job) => job.status !== "queued" && job.status !== "running" && job.status !== "receiving",
      ),
    ).toBe(true);
    const seqOf = new Map(
      (await jobRows(db(), carolsProject)).map((row) => [row.id, Number(row.seq)]),
    );
    const seqs = settled.map((job) => seqOf.get(job.id) ?? 0);
    for (let index = 1; index < seqs.length; index += 1)
      expect(seqs[index] ?? 0).toBeLessThan(seqs[index - 1] ?? 0);
    const all = pageJobs((await stage.carol.request(`${JOBS.list(carolsProject)}?limit=200`)).body);
    expect(all).toHaveLength(120);
    expect(new Set(all.map((job) => job.id)).size).toBe(120);
    expect(
      pageJobs((await stage.carol.request(`${JOBS.list(carolsProject)}?limit=0`)).body),
    ).toHaveLength(3);
  }, 30_000);
});

describe("读只读库（规格 DJ-25）", () => {
  it("读清单和读一条：参考工程的调用数是 0、暂存盘一个字节没动、派工器没有醒", async () => {
    const calls = stage.project.calls.length;
    const pending = stage.timers.pendingCount();
    const before = await snapshot(stage.stagingRoot);
    expect((await stage.carol.compatList("?app=carols-app")).status).toBe(200);
    expect((await stage.carol.request(JOBS.list(stage.projectId))).status).toBe(404);
    const row = (await jobRows(db(), stage.projectId))[0];
    if (row === undefined) throw new Error("没有工单");
    expect((await stage.alice.request(JOBS.job(row.id))).status).toBe(200);
    expect((await stage.chief.request(JOBS.list(stage.projectId))).status).toBe(200);
    expect(stage.project.calls).toHaveLength(calls);
    expect(await snapshot(stage.stagingRoot)).toEqual(before);
    expect(stage.timers.pendingCount()).toBe(pending);
  });
});

describe("编号与工程参数（规格 DJ-66）", () => {
  it("开两条工单：job 是两个递增的整数，清单条目的 id 等于它；app 给短名：成；给编号或显示名：404", async () => {
    const first = await stage.chief.exportJob({ app: "demo-app" });
    const second = await stage.chief.exportJob({ app: "demo-app" });
    expect(first.body).toMatchObject({ ok: true });
    const a = (first.body as { job: number }).job;
    const b = (second.body as { job: number }).job;
    expect(Number.isInteger(a) && Number.isInteger(b)).toBe(true);
    expect(b).toBeGreaterThan(a);
    const ids = compatJobs((await stage.chief.compatList("?app=demo-app")).body).map(
      (entry) => entry.id,
    );
    expect(ids).toContain(a);
    expect(ids).toContain(b);
    expect((await stage.chief.exportJob({ app: stage.projectId })).status).toBe(404);
    expect((await stage.chief.exportJob({ app: "Dave 的工程" })).status).toBe(404);
    expect((await stage.chief.exportJob({ app: "daves-app" })).status).toBe(200);
  });
});
