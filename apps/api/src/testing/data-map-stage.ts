import type { DataMapShape, LocationShape, ProjectDataShape } from "@nexus/data-map";
import type { Db } from "@nexus/db";
import type { Connection } from "@nexus/servers";
import { sql } from "drizzle-orm";
import { declaration, type DeployStage, type Person } from "./deploy-stage.ts";
import { fresh, ownHost, type Ready } from "./deploy-flow.ts";
import { bindingIdOf, releaseIdOf } from "./deploy-tables.ts";
import { dumpWarnings, type Reply } from "./kit.ts";

/**
 * 数据地图集成测试的公用件（设计 13「验证」，2026-12-04 T-0097）：路由小抄、读地图、备好一个发成过且量过的落点、
 * 直读两张表和事件。现场本身（装应用、登人、推文件、假服务器）在 deploy-stage.ts——数据地图的落点就是发成过的绑定。
 * 等条件用 whenIdle 加拨表，不睡固定时长。
 */

export const DATA_MAP = {
  root: "/api/v1/data-map",
  refresh: "/api/v1/data-map/refresh",
} as const;

/** 一份数据声明：[相对路径, file 或 dir, 备注]。 */
export function dataDeclaration(
  paths: ReadonlyArray<readonly [string, "file" | "dir", string?]>,
): string {
  return JSON.stringify({
    paths: paths.map(([path, kind, note]) => ({ path, kind, note: note ?? "" })),
  });
}

/** 设计 13 的例子：一个库文件、一个目录。 */
export const TWO_PATHS = dataDeclaration([
  ["data/app.db", "file", "主库；每夜热备两份"],
  ["files/pdfs", "dir", "上传的PDF；来源是网页上传"],
]);

/** 读数据地图：200 就回正文；不是 200 把回应和 warn/error 日志一起摊开（红时当场有现场）。 */
export async function readMap(
  stage: DeployStage,
  person: Person,
  projectId?: string,
): Promise<DataMapShape> {
  const reply: Reply = await person.request(
    projectId === undefined ? DATA_MAP.root : `${DATA_MAP.root}?projectId=${projectId}`,
  );
  if (reply.status !== 200) {
    throw new Error(
      `读数据地图没有回 200：${String(reply.status)} ${JSON.stringify(reply.body)}\n${dumpWarnings(stage.app)}`,
    );
  }
  return reply.body as DataMapShape;
}

export function projectOf(map: DataMapShape, projectId: string): ProjectDataShape {
  const project = map.projects.find((candidate) => candidate.projectId === projectId);
  if (project === undefined) throw new Error(`数据地图里没有工程 ${projectId}`);
  return project;
}

export function locationOf(project: ProjectDataShape, bindingId: string): LocationShape {
  const location = project.locations.find((candidate) => candidate.bindingId === bindingId);
  if (location === undefined)
    throw new Error(`工程 ${project.projectId} 的数据地图里没有落点 ${bindingId}`);
  return location;
}

/** 直接跑一轮测量、等它落地（不等定时器醒）。 */
export async function measureRound(stage: DeployStage): Promise<void> {
  await stage.app.dataMap.measure.runRound();
  await stage.app.dataMap.service.whenIdle();
}

/** 直接跑一轮审计、等它落地。 */
export async function auditRound(stage: DeployStage): Promise<void> {
  await stage.app.dataMap.audit.runRound();
  await stage.app.dataMap.service.whenIdle();
}

export interface Deployed extends Ready {
  releaseId: string;
}

/**
 * 备好一处发成过的落点：带部署声明和数据声明的工程、管理员登记一台（自己的主机名）并绑上、发一次、等发成即量落地。
 * settled 等发布收场，也等发成那一刻的回调（数据地图的测量、审计）跑完。
 */
export async function deployed(
  stage: DeployStage,
  prefix: string,
  data: string | null = TWO_PATHS,
  connection: Connection = ownHost(prefix),
): Promise<Deployed> {
  const projectId = await stage.alice.newProject(fresh(`${prefix}-proj`));
  const head = await stage.pushFiles(projectId, {
    "nexus.deploy.json": declaration(),
    // null 是「这一版没有声明文件」（规格 DM-13 的 missing）。
    ...(data === null ? {} : { "nexus.data.json": data }),
    "README.md": "# hello\n",
  });
  const serverId = await stage.chief.server(fresh(`${prefix}-srv`), { connection });
  const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
  const releaseId = releaseIdOf(await stage.alice.release(bindingId));
  await stage.settled();
  return { projectId, serverId, bindingId, head, host: connection, releaseId };
}

// ---- 直读表与事件 ----

export interface LocationRowView {
  binding_id: string;
  project_id: string;
  server_id: string;
  deployed_commit: string;
  measured_at: string | null;
  problem: string;
  declaration: { source: string; commit: string; paths: unknown[]; reason: string };
  paths: unknown[];
  audit: { checkedAt: string; findings: unknown[]; reason: string };
}

export async function locationRows(
  db: Db,
  bindingIds?: readonly string[],
): Promise<LocationRowView[]> {
  const rows = await db.execute(
    bindingIds === undefined
      ? sql`select binding_id, project_id, server_id, deployed_commit, measured_at, problem, declaration, paths, audit from data_map_locations order by binding_id`
      : sql`select binding_id, project_id, server_id, deployed_commit, measured_at, problem, declaration, paths, audit from data_map_locations where binding_id in (${sql.join(
          bindingIds.map((id) => sql`${id}`),
          sql`, `,
        )}) order by binding_id`,
  );
  return rows.rows as unknown as LocationRowView[];
}

export async function locationCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from data_map_locations`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

/** data_map_rounds 那一行：started_at 是 Postgres 的文本；一轮都没跑过是 null。 */
export async function roundStartedAt(db: Db): Promise<string | null> {
  const rows = await db.execute(sql`select started_at from data_map_rounds where id = 1`);
  return (rows.rows as unknown as Array<{ started_at: string | null }>)[0]?.started_at ?? null;
}

/** 事件表里 source 是 data-map 的行数（规格 DM-04：恒为 0）。 */
export async function dataMapEventCount(db: Db): Promise<number> {
  const rows = await db.execute(
    sql`select count(*)::int as n from events where source = 'data-map'`,
  );
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

/** 别人的表：绑定、服务器、事件的总行数（规格 DM-07「只读别人」的前后对比用）。 */
export async function foreignCounts(db: Db): Promise<[number, number, number]> {
  const rows = await db.execute(
    sql`select (select count(*)::int from deploy_bindings) as b, (select count(*)::int from servers) as s, (select count(*)::int from events) as e`,
  );
  const row = (rows.rows as unknown as Array<{ b: number; s: number; e: number }>)[0];
  return [row?.b ?? 0, row?.s ?? 0, row?.e ?? 0];
}
