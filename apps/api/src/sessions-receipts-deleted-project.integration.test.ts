import type { DatabaseHandle, Db } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { remove } from "./testing/deletion.ts";
import { fresh } from "./testing/deploy-flow.ts";
import { type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 工程已删的回执（规格 A-83，2026-12-04 T-0097）：工程删掉之后它的回执还在库里（P-47、RL-59 的勘误：历史比工程活得久）。
 * 管理员的清单里照旧有——过滤和 hasMore 的探测两处都放行；原主人和别的非管理员的清单里没有。
 * 回执照量直写进表（201 份够了验分页那一半），工程走真路由删。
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

async function seedReceipts(
  projectId: string,
  audience: "user" | "platform",
  count: number,
): Promise<void> {
  await db().execute(
    sql`insert into receipts (session_id, project_id, audience, status, report, asks, emits, text, at)
      select gen_random_uuid(), ${projectId}::uuid, ${audience}, 'done', '回执 ' || g, '[]'::jsonb, '[]'::jsonb, null, now()
      from generate_series(1, ${count}) as g`,
  );
}

async function receiptCount(projectId: string): Promise<number> {
  const rows = await db().execute(
    sql`select count(*)::int as n from receipts where project_id = ${projectId}`,
  );
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

interface Page {
  receipts: Array<Record<string, unknown> & { projectId: string }>;
  nextAfter: number;
  hasMore: boolean;
}

async function inbox(
  person: DeployStage["alice"],
  query: { audience?: "user" | "platform"; projectId?: string; after?: number } = {},
): Promise<Page> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const suffix = params.size === 0 ? "" : `?${params.toString()}`;
  const reply = await person.request(`/api/v1/receipts${suffix}`);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body as Page;
}

describe("工程已删的回执（规格 A-83）", () => {
  it("删一个交过回执的工程：回执还在库里；管理员的清单里照旧有（两个受众、分页和 hasMore 都对）、行的形状和别的行一样；原主人和别的非管理员的清单里没有", async () => {
    const dead = await stage.alice.newProject(fresh("a83-dead-proj"));
    const live = await stage.alice.newProject(fresh("a83-live-proj"));
    await seedReceipts(dead, "user", 201);
    await seedReceipts(dead, "platform", 2);
    await seedReceipts(live, "user", 1);

    // 删之前：原主人看得见自己的，分页和 hasMore 也对。
    const owned = await inbox(stage.alice, { audience: "user", projectId: dead });
    expect(owned.receipts).toHaveLength(200);
    expect(owned.hasMore).toBe(true);

    expect((await remove(stage.app.app, stage.alice.cookie, dead)).status).toBe(200);
    expect(await receiptCount(dead), "回执不随工程删").toBe(203);

    // 管理员：两页取完 201 条；给平台的那两份也读得到；整份清单里也有它的。
    const first = await inbox(stage.chief, { audience: "user", projectId: dead });
    expect(first.receipts).toHaveLength(200);
    expect(first.receipts.every((receipt) => receipt.projectId === dead)).toBe(true);
    expect(first.hasMore).toBe(true);
    const second = await inbox(stage.chief, {
      audience: "user",
      projectId: dead,
      after: first.nextAfter,
    });
    expect(second.receipts).toHaveLength(1);
    expect(second.hasMore).toBe(false);
    expect(Number(second.receipts[0]?.seq)).toBeGreaterThan(Number(first.receipts[199]?.seq));
    expect(
      (await inbox(stage.chief, { audience: "platform", projectId: dead })).receipts,
    ).toHaveLength(2);
    expect(
      (await inbox(stage.chief, { audience: "user" })).receipts.filter(
        (receipt) => receipt.projectId === dead,
      ),
    ).toHaveLength(200);
    // 行的形状和在的工程的那一行一模一样（页面照 projectId 认出「工程已删除」）。
    const liveRow = (await inbox(stage.chief, { audience: "user", projectId: live })).receipts[0];
    expect(Object.keys(first.receipts[0] ?? {}).sort()).toEqual(Object.keys(liveRow ?? {}).sort());

    // 原主人：工程没了，一份也读不到，hasMore 不多报；在的那个工程照旧读得到。
    const owner = await inbox(stage.alice, { audience: "user", projectId: dead });
    expect(owner.receipts).toEqual([]);
    expect(owner.hasMore).toBe(false);
    expect(
      (await inbox(stage.alice, { audience: "user" })).receipts.map((receipt) => receipt.projectId),
    ).toEqual([live]);
    // 别的非管理员：也没有。
    const stranger = await inbox(stage.bob, { audience: "user", projectId: dead });
    expect(stranger.receipts).toEqual([]);
    expect(stranger.hasMore).toBe(false);
  }, 60_000);
});
