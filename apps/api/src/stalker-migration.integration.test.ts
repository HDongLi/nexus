import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * 迁移 0040_stalker_demo_and_subitems 的存量库实弹（2026-12-12 T-0135，设计 §3.3 第 5 条）。
 * 空库重放（migrate:check）看不出回填次序的错：旧 stalker_items_ball_kind_check 不认 agent_role，
 * 先 UPDATE 再 DROP 会在存量库上当场撞约束。这里先把库迁到 0040 之前、灌旧枚举数据，再放 0040。
 */

const DRIZZLE_DIR = fileURLToPath(new URL("../drizzle/", import.meta.url));
const TARGET_TAG = "0040_stalker_demo_and_subitems";

let database: DatabaseHandle;
let partialDir: string;

interface JournalEntry {
  idx: number;
  tag: string;
}

async function writePartialMigrations(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "stalker-0040-"));
  await mkdir(join(dir, "meta"));
  const journal = JSON.parse(
    await readFile(join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8"),
  ) as {
    entries: JournalEntry[];
  };
  const cut = journal.entries.findIndex((e) => e.tag === TARGET_TAG);
  if (cut < 0) throw new Error(`日志里没有 ${TARGET_TAG}`);
  const before = journal.entries.slice(0, cut);
  await writeFile(
    join(dir, "meta", "_journal.json"),
    JSON.stringify({ ...journal, entries: before }),
  );
  const wanted = new Set(before.map((e) => `${e.tag}.sql`));
  for (const name of await readdir(DRIZZLE_DIR)) {
    if (wanted.has(name)) await copyFile(join(DRIZZLE_DIR, name), join(dir, name));
  }
  return dir;
}

const T0 = "2026-12-01T00:00:00.000Z";
const T_PLEDGE = "2026-12-01T01:00:00.000Z";
const T_BREACH = "2026-12-01T02:00:00.000Z";

async function insertLegacyItem(
  id: string,
  fields: { ballKind: string; matrixState: string; status: string; breachedAt?: string },
): Promise<void> {
  await database.db.execute(sql`
    insert into stalker_items (id, correlation_key, source_kind, title, matrix_state, status,
      ball_kind, ball_label, expected_next, breached_at, created_at, updated_at)
    values (${id}, ${`legacy:${id}`}, 'custom', '存量追溯项', ${fields.matrixState}, ${fields.status},
      ${fields.ballKind}, '旧球权', '[]'::jsonb, ${fields.breachedAt ?? null}, ${T0}, ${T0})`);
}

async function insertLegacyStep(
  itemId: string,
  toState: string,
  ballKind: string,
  at: string,
): Promise<void> {
  await database.db.execute(sql`
    insert into stalker_steps (item_id, idempotency_key, to_state, direction, to_status, ball_kind,
      ball_label, query_streak, hop_count, summary, occurred_at)
    values (${itemId}, ${`legacy:${randomUUID()}`}, ${toState}, 'up', 'open', ${ballKind},
      '旧球权', 0, 0, '存量步进', ${at})`);
}

beforeAll(async () => {
  partialDir = await writePartialMigrations();
  database = await createDatabase({});
  await runMigrations(database, partialDir);
}, 60_000);

afterAll(async () => {
  await database.close();
  await rm(partialDir, { recursive: true, force: true });
});

describe("0040 迁移：存量旧球权枚举无损回填", () => {
  it("project_queue / sandbox_session 并入 agent_role 并回填执行阶段；has_pledged 与 breach_kind 按步进史回填；新 CHECK 生效", async () => {
    const queued = randomUUID();
    const sandboxed = randomUUID();
    const pledged = randomUUID();
    const pledgeBreached = randomUUID();
    const unaccepted = randomUUID();
    await insertLegacyItem(queued, {
      ballKind: "project_queue",
      matrixState: "directive",
      status: "open",
    });
    await insertLegacyItem(sandboxed, {
      ballKind: "sandbox_session",
      matrixState: "pledge",
      status: "working",
    });
    await insertLegacyItem(pledged, {
      ballKind: "project_admin",
      matrixState: "report",
      status: "open",
    });
    await insertLegacyItem(pledgeBreached, {
      ballKind: "project_admin",
      matrixState: "expired",
      status: "expired",
      breachedAt: T_BREACH,
    });
    await insertLegacyItem(unaccepted, {
      ballKind: "system_admin",
      matrixState: "expired",
      status: "expired",
      breachedAt: T_BREACH,
    });
    await insertLegacyStep(queued, "directive", "project_queue", T0);
    await insertLegacyStep(sandboxed, "pledge", "sandbox_session", T0);
    await insertLegacyStep(pledged, "pledge", "sandbox_session", T_PLEDGE);
    await insertLegacyStep(pledgeBreached, "pledge", "sandbox_session", T_PLEDGE);
    await insertLegacyStep(unaccepted, "directive", "project_queue", T0);

    await runMigrations(database, DRIZZLE_DIR);

    const items = await database.db.execute<{
      id: string;
      ball_kind: string;
      execution_stage: string;
      has_pledged: boolean;
      breach_kind: string | null;
    }>(sql`select id, ball_kind, execution_stage, has_pledged, breach_kind from stalker_items`);
    const byId = new Map(items.rows.map((r) => [r.id, r]));
    expect(byId.get(queued)).toMatchObject({
      ball_kind: "agent_role",
      execution_stage: "queued",
      has_pledged: false,
      breach_kind: null,
    });
    expect(byId.get(sandboxed)).toMatchObject({
      ball_kind: "agent_role",
      execution_stage: "in_sandbox",
      has_pledged: true,
    });
    expect(byId.get(pledged)).toMatchObject({ execution_stage: "idle", has_pledged: true });
    expect(byId.get(pledgeBreached)).toMatchObject({ breach_kind: "pledge_breach" });
    expect(byId.get(unaccepted)).toMatchObject({
      breach_kind: "unaccepted_timeout",
      has_pledged: false,
    });

    const legacySteps = await database.db.execute<{ n: number }>(
      sql`select count(*)::int as n from stalker_steps where ball_kind in ('project_queue', 'sandbox_session')`,
    );
    expect(legacySteps.rows[0]?.n).toBe(0);

    // 新 CHECK：两表都拒绝旧枚举
    await expect(
      insertLegacyItem(randomUUID(), {
        ballKind: "project_queue",
        matrixState: "opinion",
        status: "open",
      }),
    ).rejects.toThrow();
    await expect(insertLegacyStep(queued, "opinion", "sandbox_session", T0)).rejects.toThrow();
  });
});
