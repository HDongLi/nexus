import { createDeployRepo } from "@nexus/deploy";
import type { DatabaseHandle, Db } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeployStage } from "./testing/deploy-stage.ts";
import { declaration, stageDeploy } from "./testing/deploy-stage.ts";
import { bindingIdOf, logRows, releaseIdOf } from "./testing/deploy-tables.ts";
import { fresh, ready } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 游标翻页与留多久（规格 RL-48、RL-58、RL-59）：日志一页 200 行、一条至多 500 行；记录清单一页 50 条、新的在前、可过滤。
 * 大批的行直写表造（真路由一条条发要几分钟）。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

interface Page<T> {
  items: T[];
  next: string | number;
  more: boolean;
}
const logPage = (
  reply: Awaited<ReturnType<DeployStage["alice"]["log"]>>,
): Page<{ seq: number; text: string }> => {
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  const body = reply.body as {
    lines: Array<{ seq: number; text: string }>;
    nextAfter: number;
    hasMore: boolean;
  };
  return { items: body.lines, next: body.nextAfter, more: body.hasMore };
};
const listPage = (
  reply: Awaited<ReturnType<DeployStage["alice"]["releases"]>>,
): Page<{ id: string; status: string; startedAt: string }> => {
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  const body = reply.body as {
    releases: Array<{ id: string; status: string; startedAt: string }>;
    nextCursor: string;
    hasMore: boolean;
  };
  return { items: body.releases, next: body.nextCursor, more: body.hasMore };
};

/** 直写一条发成的发布记录（没有绑定），回它的编号。secondsAgo 让几条的发起时间错开（大的早）。 */
async function seedRelease(
  projectId: string,
  serverId: string,
  createdById: string,
  secondsAgo = 0,
): Promise<string> {
  const id = randomUUID();
  const at = new Date(stage.clock.now().getTime() - secondsAgo * 1_000).toISOString();
  await db().execute(sql`
    insert into deploy_releases (id, project_id, server_id, server_name, binding_id, occupied_binding_id, commit, trigger, status, step, reason, switched_back, created_by_id, started_at, finished_at, steps, pending_migrations)
    values (${id}, ${projectId}::uuid, ${serverId}::uuid, 'seed', null, null, ${"a".repeat(40)}, 'person', 'succeeded', 'cleanup', '', false, ${createdById}::uuid, ${at}::timestamptz, ${at}::timestamptz, '[]', null)`);
  return id;
}

describe("日志按游标读、至多留 500 行（规格 RL-48、RL-59）", () => {
  it("造 450 行分三次取完：恰好 450 行、序号从 1 连续、没有重；每页的 nextAfter、hasMore 如实；读到头再读是空的", async () => {
    const { alice, bob, chief } = stage;
    const { projectId, serverId } = await ready(stage, "logpage");
    const id = await seedRelease(projectId, serverId, alice.id);
    const repo = createDeployRepo();
    await db().transaction(async (tx) => {
      for (let seq = 1; seq <= 450; seq += 1) {
        await repo.appendLog(tx, id, `第 ${String(seq)} 行`, stage.clock.now(), 500);
      }
    });

    const first = logPage(await alice.log(id));
    expect(first.items).toHaveLength(200);
    expect(first).toMatchObject({ next: 200, more: true });
    const second = logPage(await alice.log(id, first.next as number));
    expect(second.items).toHaveLength(200);
    expect(second).toMatchObject({ next: 400, more: true });
    const third = logPage(await alice.log(id, second.next as number));
    expect(third.items).toHaveLength(50);
    expect(third).toMatchObject({ next: 450, more: false });
    const all = [...first.items, ...second.items, ...third.items];
    expect(all.map((line) => line.seq)).toEqual(
      Array.from({ length: 450 }, (_value, index) => index + 1),
    );
    expect(new Set(all.map((line) => line.seq)).size).toBe(450);
    expect(all[0]?.text).toBe("第 1 行");
    expect(all.at(-1)?.text).toBe("第 450 行");
    const end = logPage(await alice.log(id, 450));
    expect(end).toMatchObject({ items: [], next: 450, more: false });

    // 乙看不见这个工程：404，和不存在一样。
    expect((await bob.log(id)).status).toBe(404);
    expect((await bob.detail(id)).status).toBe(404);
    // 管理员看得见。
    expect((await chief.log(id)).status).toBe(200);
  }, 60_000);

  it("直写表造一条 500 行日志的发布，再追加一行：仍是 500 行、最早的被挤掉（规格 RL-59）", async () => {
    const { alice } = stage;
    const { projectId, serverId } = await ready(stage, "trim");
    const id = await seedRelease(projectId, serverId, alice.id);
    const repo = createDeployRepo();
    await db().transaction(async (tx) => {
      for (let seq = 1; seq <= 500; seq += 1) {
        await repo.appendLog(tx, id, `第 ${String(seq)} 行`, stage.clock.now(), 500);
      }
    });
    const before = await logRows(db(), id);
    expect(before).toHaveLength(500);
    expect(before[0]?.seq).toBe(1);
    await db().transaction((tx) => repo.appendLog(tx, id, "新的一行", stage.clock.now(), 500));
    const rows = await logRows(db(), id);
    expect(rows).toHaveLength(500);
    expect(rows[0]).toMatchObject({ seq: 2, text: "第 2 行" });
    expect(rows.at(-1)).toMatchObject({ seq: 501, text: "新的一行" });
  }, 60_000);
});

describe("记录清单按游标翻页、可过滤（规格 RL-58）", () => {
  it("造 120 条分三次取完：恰好 120 条、新的在前、没有重；按状态过滤只剩那一类；游标不是已有的编号回 400", async () => {
    const { alice } = stage;
    const { projectId, serverId } = await ready(stage, "listpage");
    const start = stage.clock.now();
    await db().execute(sql`
      insert into deploy_releases (id, project_id, server_id, server_name, binding_id, occupied_binding_id, commit, trigger, status, step, reason, switched_back, created_by_id, started_at, finished_at, steps, pending_migrations)
      select gen_random_uuid(), ${projectId}::uuid, ${serverId}::uuid, 'seed', null, null, ${"b".repeat(40)}, 'person',
             case when i % 3 = 0 then 'failed' else 'succeeded' end, 'cleanup', '', false, ${alice.id}::uuid,
             ${start.toISOString()}::timestamptz - make_interval(secs => i::double precision), ${start.toISOString()}::timestamptz, '[]', null
      from generate_series(1, 120) as i`);

    const first = listPage(await alice.releases(`?projectId=${projectId}`));
    expect(first.items).toHaveLength(50);
    expect(first.more).toBe(true);
    const second = listPage(await alice.releases(`?projectId=${projectId}&cursor=${first.next}`));
    expect(second.items).toHaveLength(50);
    expect(second.more).toBe(true);
    const third = listPage(await alice.releases(`?projectId=${projectId}&cursor=${second.next}`));
    expect(third.items).toHaveLength(20);
    expect(third.more).toBe(false);
    const all = [...first.items, ...second.items, ...third.items];
    expect(new Set(all.map((row) => row.id)).size).toBe(120);
    const times = all.map((row) => Date.parse(row.startedAt));
    expect(
      times.every((time, index) => index === 0 || (times[index - 1] ?? 0) >= time),
      "新的在前",
    ).toBe(true);
    expect(new Set(times).size, "发起时间各不相同").toBe(120);

    const failed = listPage(await alice.releases(`?projectId=${projectId}&status=failed`));
    expect(failed.items).toHaveLength(40);
    expect(failed.items.every((row) => row.status === "failed")).toBe(true);
    const byServer = listPage(await alice.releases(`?serverId=${serverId}&status=succeeded`));
    expect(byServer.items).toHaveLength(50);
    expect(byServer.more).toBe(true);

    const bad = await alice.releases(`?projectId=${projectId}&cursor=${randomUUID()}`);
    expect(bad.status).toBe(400);
    expect(bad.error?.code).toBe("invalid_request");
  }, 60_000);

  it("乙看不见的工程和服务器：那些记录不在乙的清单里；乙自己工程的有", async () => {
    const { alice, bob, chief } = stage;
    const theirs = await ready(stage, "list-theirs");
    for (let index = 0; index < 3; index += 1)
      await seedRelease(theirs.projectId, theirs.serverId, alice.id);
    const serverId = await chief.server(fresh("list-bob-srv"), {
      connection: { user: "deploy", host: `${fresh("list-bob")}.example`, port: 22 },
    });
    const mine = await bob.newProject(fresh("list-bob-proj"));
    await stage.pushFiles(mine, { "README.md": "# 乙的\n", "nexus.deploy.json": declaration() });
    const bindingId = bindingIdOf(await chief.bind(mine, serverId));
    const own = releaseIdOf(await bob.release(bindingId));
    await stage.settled();

    const seen = listPage(await bob.releases());
    expect(seen.items.map((row) => row.id)).toContain(own);
    expect(seen.items.some((row) => row.id !== own)).toBe(false);
    const filtered = listPage(await bob.releases(`?serverId=${theirs.serverId}`));
    expect(filtered.items).toEqual([]);
  }, 60_000);
});

describe("原始输出的日志每台服务器只留最近 10 次（规格 RL-59；审查 D-10 的 B11）", () => {
  it("直写表造一台服务器 12 条发成的发布、另一台 3 条，各放一个原始输出文件；平台启动时轮换：前一台只剩最新 10 条的文件，另一台 3 个不动", async () => {
    const { alice, chief } = stage;
    const { projectId, serverId } = await ready(stage, "rawkeep");
    const other = await chief.server(fresh("rawkeep-srv-2"), {
      connection: { user: "deploy", host: `${fresh("rawkeep")}.example`, port: 22 },
    });
    // 发起时间各错开一秒：第 0 条最新。
    const mine: string[] = [];
    for (let index = 0; index < 12; index += 1)
      mine.push(await seedRelease(projectId, serverId, alice.id, index));
    const theirs: string[] = [];
    for (let index = 0; index < 3; index += 1)
      theirs.push(await seedRelease(projectId, other, alice.id, index));
    // 一次发布一个原始输出文件（平时是 record 写的）：12 加 3 个都先放好。
    const dataDir = join(stage.dataDir, "rawkeep");
    const rawDir = join(dataDir, "deploy", "raw", projectId);
    await mkdir(rawDir, { recursive: true });
    for (const id of [...mine, ...theirs])
      await writeFile(join(rawDir, `${id}.log`), "exit=0\n", "utf8");

    // 装一个读这个数据目录的应用：听端口之前对账，对账之前先轮换一遍。
    const local = await stageDeploy(db(), { dataDir, projectsRoot: stage.projectsRoot });
    try {
      const names = (await readdir(rawDir)).map((name) => name.replace(/\.log$/u, "")).sort();
      // 最新的 10 条（第 0 到第 9）留下，最早的两条删掉；另一台的 3 条不在「每台服务器 10 个」的账里，一个不动。
      expect(names).toEqual([...mine.slice(0, 10), ...theirs].sort());
    } finally {
      await local.stop();
    }
  }, 60_000);
});
