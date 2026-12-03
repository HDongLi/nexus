import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import { createProjectDocsRepo, type ProjectDocsRepo } from "@nexus/project-docs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sql, type SQL } from "drizzle-orm";

/**
 * 工程文档集成测试直读表、直写盘的小抄（设计 10「验证」，2026-12-03 T-0091）：上传记录表和事件表的全行、往文档根里直接放文件、
 * 两个「写入之后故意抛错」的桩（规格 PD-45）。现场本身在 project-docs-stage.ts。只有集成测试会 import 它。
 */

type RawRow = Record<string, unknown>;
const toDate = (value: unknown): Date => new Date(value as string);

export interface UploadRowRow {
  id: string;
  seq: number;
  project_id: string;
  path: string;
  declared_bytes: number;
  received_bytes: number;
  status: string;
  reason: string;
  created_by_id: string;
  created_at: Date;
  last_active_at: Date;
  finished_at: Date | null;
}

/** 上传记录表的全行，按 seq 先后。 */
export async function uploadRows(db: Db): Promise<UploadRowRow[]> {
  const rows = await db.execute(
    sql`select id, seq, project_id, path, declared_bytes, received_bytes, status, reason, created_by_id, created_at, last_active_at, finished_at from project_docs_uploads order by seq`,
  );
  return (rows.rows as RawRow[]).map((row) => ({
    id: row.id as string,
    seq: Number(row.seq),
    project_id: row.project_id as string,
    path: row.path as string,
    declared_bytes: Number(row.declared_bytes),
    received_bytes: Number(row.received_bytes),
    status: row.status as string,
    reason: row.reason as string,
    created_by_id: row.created_by_id as string,
    created_at: toDate(row.created_at),
    last_active_at: toDate(row.last_active_at),
    finished_at: row.finished_at === null ? null : toDate(row.finished_at),
  }));
}

export interface DocsEvent {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

/** 工程文档模块发的事件，按写入的先后；给了类型只回那一种。 */
export async function docsEvents(db: Db, type?: string): Promise<DocsEvent[]> {
  const condition: SQL[] = [sql`source = 'project-docs'`];
  if (type !== undefined) condition.push(sql`type = ${type}`);
  const rows = await db.execute(
    sql`select type, source, subject, payload, trace_id from events where ${sql.join(condition, sql` and `)} order by id`,
  );
  return (rows.rows as RawRow[]).map((row) => ({
    type: row.type as string,
    source: row.source as string,
    subject: (row.subject ?? null) as string | null,
    payload: row.payload as Record<string, unknown>,
    trace_id: (row.trace_id ?? null) as string | null,
  }));
}

/** 某个来源的事件数（规格 PD-10：队列、发布的事件数不变）。 */
export async function eventsOfSource(db: Db, source: string): Promise<number> {
  const rows = await db.execute(
    sql`select count(*)::int as n from events where source = ${source}`,
  );
  return Number((rows.rows as RawRow[])[0]?.n ?? 0);
}

export async function clearProjectDocs(db: Db): Promise<void> {
  await db.execute(sql`delete from project_docs_uploads`);
  await db.execute(sql`delete from events where source = 'project-docs'`);
}

// ---- 直写盘的小抄 ----

/** 往文档根里直接放一个文件：父目录一并建出来。 */
export async function putFile(
  root: string,
  projectId: string,
  relative: string,
  content: string | Uint8Array,
): Promise<void> {
  const target = join(root, projectId, ...relative.split("/"));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

/** 读文档根里的一个文件。 */
export function readDocFile(root: string, projectId: string, relative: string): Promise<Buffer> {
  return readFile(join(root, projectId, ...relative.split("/")));
}

/** 目录下有什么（不递归，排好序）；目录不在就是空。 */
export async function listDir(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

// ---- 读回应的小抄 ----

/** 接口上的条目（七键，规格 PD-25）。 */
export interface Entry {
  path: string;
  name: string;
  kind: "directory" | "file";
  size: number;
  mimeType: string;
  hasChildren: boolean;
}
interface ReplyBody {
  body: unknown;
}
/** 清单回应里的 entries（列目录、子文件夹、搜索都是这个键）。 */
export const entriesOf = (reply: ReplyBody, key = "entries"): Entry[] =>
  (reply.body as Record<string, Entry[]>)[key] ?? [];
/** 单个条目的回应（新建、改名、复制、移动）里的 entry。 */
export const entryOf = (reply: ReplyBody): Entry => (reply.body as { entry: Entry }).entry;
/** 清单回应里的路径。 */
export const names = (reply: ReplyBody): string[] => entriesOf(reply).map((entry) => entry.path);

// ---- 写入之后故意抛错的桩（规格 PD-45） ----

/** 仓储的桩（同发布模块的 throwingDeployRepo）：after 那个方法先照真做、再抛。 */
export function throwingRepo(after: keyof ProjectDocsRepo): ProjectDocsRepo {
  const base = createProjectDocsRepo();
  const original = base[after] as (...args: unknown[]) => unknown;
  return {
    ...base,
    [after]: async (...args: unknown[]) => {
      await original.apply(base, args);
      throw new Error(`桩：${after} 写入之后故意抛错`);
    },
  } as ProjectDocsRepo;
}

/**
 * 事件日志的桩：事件写进去之后故意抛错。删除、改名这些场合在库里只有事件一样写入（盘上的改动在事务之前，设计 10「事件」），
 * 要验「事件写不进去就回滚、只回 500」只能从这一头下手。调用方在事务里调它，抛出去事务就回滚。
 */
export function throwingEventLog(real: EventLog): EventLog {
  return {
    ...real,
    async emit(input, tx) {
      await real.emit(input, tx);
      throw new Error("桩：事件写入之后故意抛错");
    },
  };
}
