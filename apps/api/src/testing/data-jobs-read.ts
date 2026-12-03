import type { Db } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql, type SQL } from "drizzle-orm";

/**
 * 数据工单集成测试直读两张表、事件表和直写造现场的小抄（2026-12-03，T-0089）。从 data-jobs-stage.ts 拆出来是为了那个文件不超 400 行。
 * 只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

// ---- 直读表与事件 ----

export interface JobRow {
  id: string;
  seq: string;
  project_id: string;
  kind: string;
  filename: string;
  status: string;
  size: string;
  declared_bytes: string;
  reason: string;
  params: unknown;
  created_by_id: string | null;
  last_actor_id: string | null;
  attempt: number;
  server_id: string | null;
  server_name: string;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

const toDate = (value: unknown): Date => new Date(value as string);
const toNullableDate = (value: unknown): Date | null => (value === null ? null : toDate(value));
const toRow = (row: Record<string, unknown>): JobRow => ({
  id: row.id as string,
  seq: String(row.seq),
  project_id: row.project_id as string,
  kind: row.kind as string,
  filename: row.filename as string,
  status: row.status as string,
  size: String(row.size),
  declared_bytes: String(row.declared_bytes),
  reason: row.reason as string,
  params: row.params,
  created_by_id: row.created_by_id as string | null,
  last_actor_id: row.last_actor_id as string | null,
  attempt: row.attempt as number,
  server_id: row.server_id as string | null,
  server_name: row.server_name as string,
  created_at: toDate(row.created_at),
  started_at: toNullableDate(row.started_at),
  finished_at: toNullableDate(row.finished_at),
});

/** 一个工程的全部工单，按序号。 */
export async function jobRows(db: Db, projectId?: string): Promise<JobRow[]> {
  const where = projectId === undefined ? sql`true` : sql`project_id = ${projectId}`;
  const rows = await db.execute(sql`select * from data_jobs where ${where} order by seq`);
  return (rows.rows as Array<Record<string, unknown>>).map(toRow);
}

export async function jobRow(db: Db, id: string): Promise<JobRow | undefined> {
  return (await jobRows(db)).find((row) => row.id === id);
}

export interface SessionRow {
  id: string;
  project_id: string;
  filename: string;
  declared_bytes: string;
  created_by_id: string | null;
  created_at: Date;
  last_active_at: Date;
}

export async function sessionRows(db: Db): Promise<SessionRow[]> {
  const rows = await db.execute(sql`select * from data_job_sessions order by id`);
  return (rows.rows as Array<Record<string, unknown>>).map((row) => ({
    id: row.id as string,
    project_id: row.project_id as string,
    filename: row.filename as string,
    declared_bytes: String(row.declared_bytes),
    created_by_id: row.created_by_id as string | null,
    created_at: toDate(row.created_at),
    last_active_at: toDate(row.last_active_at),
  }));
}

export interface EventRow {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

/** 数据工单模块发的事件，按写入的先后。 */
export async function dataJobsEvents(db: Db, subject?: string): Promise<EventRow[]> {
  const conditions: SQL[] = [sql`source = 'data-jobs'`];
  if (subject !== undefined) conditions.push(sql`subject = ${subject}`);
  const rows = await db.execute(
    sql`select type, source, subject, payload, trace_id from events where ${sql.join(conditions, sql` and `)} order by id`,
  );
  return rows.rows as unknown as EventRow[];
}

export async function eventCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from events`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

/** 清掉数据工单的两张表和它的事件。 */
export async function clearDataJobs(db: Db): Promise<void> {
  await db.execute(sql`delete from data_job_sessions`);
  await db.execute(sql`delete from data_jobs`);
  await db.execute(sql`delete from events where source = 'data-jobs'`);
}

/**
 * 直写表造一条工单（规格 DJ-56、DJ-57、DJ-76：不请求接口，直接摆出现场）。状态、时刻、序号都由调用方定；
 * 收件中的那条要不要在暂存里放文件由放文件的人自己决定（fileBytes 给了就放一个这么大的文件）。
 */
export async function seedJob(
  db: Db,
  input: {
    projectId: string;
    kind?: "ingest" | "export";
    status: string;
    filename?: string;
    size?: number;
    reason?: string;
    createdAt?: Date;
    startedAt?: Date | null;
    finishedAt?: Date | null;
    stagingRoot?: string;
    fileBytes?: number;
  },
): Promise<JobRow> {
  const id = randomUUID();
  const at = input.createdAt ?? new Date();
  const filename = input.filename ?? (input.kind === "export" ? "out.zip" : "in.pdf");
  const nullable = (value: Date | null | undefined): string | null =>
    value === undefined || value === null ? null : value.toISOString();
  await db.execute(
    sql`insert into data_jobs (id, project_id, kind, filename, status, size, reason, created_at, started_at, finished_at) values (${id}, ${input.projectId}, ${input.kind ?? "ingest"}, ${filename}, ${input.status}, ${input.size ?? 0}, ${input.reason ?? ""}, ${at.toISOString()}, ${nullable(input.startedAt)}::timestamptz, ${nullable(input.finishedAt)}::timestamptz)`,
  );
  if (input.stagingRoot !== undefined && input.fileBytes !== undefined) {
    await mkdir(join(input.stagingRoot, "jobs", id), { recursive: true });
    await writeFile(
      join(input.stagingRoot, "jobs", id, filename),
      Buffer.alloc(input.fileBytes, 0x61),
    );
  }
  const row = await jobRow(db, id);
  if (row === undefined) throw new Error("工单写进去了却读不回来");
  return row;
}
