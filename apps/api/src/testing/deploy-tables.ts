import type { Db } from "@nexus/db";
import { createDeployRepo, type DeployRepo, type FakeServerExecutor } from "@nexus/deploy";
import { sql, type SQL } from "drizzle-orm";
import type { Reply } from "./kit.ts";

/**
 * 发布集成测试的直读件（2026-11-30，T-0052；从 deploy-stage.ts 拆出来只为每个文件不超 400 行）：
 * 三张表的一行、deploy 事件的直读、清表，和几个断言用的小抄。现场本身（装应用、登人、推文件）在 deploy-stage.ts。
 */

// ---- 直读表与事件 ----

/** deploy_bindings 的一行（时间列是 Postgres 的文本，同 kit 的口径）。 */
export interface BindingRow {
  id: string;
  project_id: string;
  server_id: string;
  enabled: boolean;
  auto_release: boolean;
  deployed_commit: string;
  deployed_at: string | null;
  ahead: boolean;
  health: string;
  health_checked_at: string | null;
  last_healthy_at: string | null;
  running_version: string;
  deployed_version: string;
  last_release_id: string | null;
  created_at: string;
  updated_at: string;
  unhealthy_rounds: number;
  auto_commit: string;
  auto_blocked_commit: string;
  unit_digest: string;
  deployed_declaration: unknown;
}

const BINDING_COLUMNS = sql`id, project_id, server_id, enabled, auto_release, deployed_commit, deployed_at, ahead, health, health_checked_at, last_healthy_at, running_version, deployed_version, last_release_id, created_at, updated_at, unhealthy_rounds, auto_commit, auto_blocked_commit, unit_digest, deployed_declaration`;

export async function bindingRow(db: Db, id: string): Promise<BindingRow | undefined> {
  const rows = await db.execute(
    sql`select ${BINDING_COLUMNS} from deploy_bindings where id = ${id}`,
  );
  return (rows.rows as unknown as BindingRow[])[0];
}

export async function bindingCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from deploy_bindings`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

/** deploy_releases 的一行。 */
export interface ReleaseRow {
  id: string;
  project_id: string;
  server_id: string;
  server_name: string;
  binding_id: string | null;
  occupied_binding_id: string | null;
  commit: string;
  trigger: string;
  status: string;
  step: string;
  reason: string;
  switched_back: boolean;
  /** 失败收场是哪一种（''、untouched、switched_back、not_switched_back、unconfirmed）。 */
  failure_kind: string;
  created_by_id: string | null;
  started_at: string;
  finished_at: string | null;
  steps: Array<{
    name: string;
    status: string;
    startedAt: string | null;
    finishedAt: string | null;
    reason: string;
  }>;
  pending_migrations: string[] | null;
}

const RELEASE_COLUMNS = sql`id, project_id, server_id, server_name, binding_id, occupied_binding_id, commit, trigger, status, step, reason, switched_back, failure_kind, created_by_id, started_at, finished_at, steps, pending_migrations`;

export async function releaseRow(db: Db, id: string): Promise<ReleaseRow | undefined> {
  const rows = await db.execute(
    sql`select ${RELEASE_COLUMNS} from deploy_releases where id = ${id}`,
  );
  return (rows.rows as unknown as ReleaseRow[])[0];
}

/** 一个工程的全部发布记录，按发起先后。 */
export async function releaseRowsOf(db: Db, projectId: string): Promise<ReleaseRow[]> {
  const rows = await db.execute(
    sql`select ${RELEASE_COLUMNS} from deploy_releases where project_id = ${projectId} order by started_at, id`,
  );
  return rows.rows as unknown as ReleaseRow[];
}

export async function releaseCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from deploy_releases`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

export async function logRows(
  db: Db,
  releaseId: string,
): Promise<Array<{ seq: number; text: string }>> {
  const rows = await db.execute(
    sql`select seq, text from deploy_release_logs where release_id = ${releaseId} order by seq`,
  );
  return rows.rows as unknown as Array<{ seq: number; text: string }>;
}

export interface DeployEventRow {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

const eventColumns = sql`type, source, subject, payload, trace_id`;

/** 发布模块发的事件，按写入的先后；可以按类型、按对象过滤。 */
export async function deployEvents(
  db: Db,
  type?: string,
  subject?: string,
): Promise<DeployEventRow[]> {
  const conditions: SQL[] = [sql`source = 'deploy'`];
  if (type !== undefined) conditions.push(sql`type = ${type}`);
  if (subject !== undefined) conditions.push(sql`subject = ${subject}`);
  const rows = await db.execute(
    sql`select ${eventColumns} from events where ${sql.join(conditions, sql` and `)} order by id`,
  );
  return rows.rows as unknown as DeployEventRow[];
}

export async function allEvents(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from events`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

/** 清掉发布模块的三张表和它发的事件。要先于 clearServers、clearProjects（绑定引用着它们）。 */
export async function clearDeploy(db: Db): Promise<void> {
  await db.execute(sql`delete from deploy_release_logs`);
  await db.execute(sql`delete from deploy_releases`);
  await db.execute(sql`delete from deploy_bindings`);
  await db.execute(sql`delete from events where source = 'deploy'`);
}

// ---- 几个断言用的小抄 ----

/** 写入之后故意抛错的仓储（规格 RL-62）：after 那个方法照常写完再抛，验同事务里的事件跟着回滚。 */
export function throwingDeployRepo(after: keyof DeployRepo): DeployRepo {
  const real = createDeployRepo();
  return new Proxy(real, {
    get(target, property: keyof DeployRepo) {
      const value = target[property];
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const result = await (value as (...inner: unknown[]) => unknown).apply(target, args);
        if (property === after)
          throw new Error(`zq-repo-throws：${String(after)} 写完之后故意抛错`);
        return result;
      };
    },
  }) as DeployRepo;
}

/** 201 或 200 的回应里的绑定编号；不是就摊开说清楚。 */
export function bindingIdOf(reply: Reply): string {
  const binding = (reply.body as { binding?: { id?: unknown } } | undefined)?.binding;
  if ((reply.status !== 201 && reply.status !== 200) || typeof binding?.id !== "string") {
    throw new Error(`绑定没有回 201 或 200：${String(reply.status)} ${JSON.stringify(reply.body)}`);
  }
  return binding.id;
}

/** 202 的回应里的发布编号。 */
export function releaseIdOf(reply: Reply): string {
  const release = (reply.body as { release?: { id?: unknown } } | undefined)?.release;
  if (reply.status !== 202 || typeof release?.id !== "string") {
    throw new Error(`发起没有回 202：${String(reply.status)} ${JSON.stringify(reply.body)}`);
  }
  return release.id;
}

/** 假服务器收到的某一步的命令（按主机、按步骤过滤）。 */
export function callsOf(fake: FakeServerExecutor, script: string, host?: string) {
  return fake.state.calls.filter(
    (item) => item.script === script && (host === undefined || item.host === host),
  );
}

/** 一台主机上假服务器看到的那条切换收到的命令，恰是「一次改名」。 */
export function switchArgs(fake: FakeServerExecutor, host: string): string[][] {
  return callsOf(fake, "switch", host).map((item) => item.args);
}
