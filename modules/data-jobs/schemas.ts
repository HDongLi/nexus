import { z } from "zod";

/**
 * 页面一族的契约形状（设计 09「契约」的「页面一族」，2026-12-03 T-0089；规格「路由与总则」「几样形状」）。
 * 路由声明、契约测试、用例三方共用同一套式子。请求、回应全是严格对象：查询串多一个键 400（规格 DJ-02）。
 *
 * DataJob 恰好十五个键：没有的时间是 null（同队列的 Task），没有的串是空串，createdById 没有是 null。
 * 枚举只有这一处定义（契约的式子），用例文件从这里转出口拿类型。
 */

const uuid = z.string().uuid();
const datetime = z.iso.datetime();

/** 已收场那一段条数的上限（规格 DJ-24）；缺省在调参里（settledLimit，50）。 */
export const SETTLED_LIMIT_MAX = 200;

export const dataJobKindSchema = z.enum(["ingest", "export"]);
export const dataJobStatusSchema = z.enum([
  "receiving",
  "queued",
  "running",
  "done",
  "failed",
  "canceled",
]);

export const dataJobSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  kind: dataJobKindSchema,
  filename: z.string(),
  status: dataJobStatusSchema,
  size: z.number().int().min(0),
  declaredBytes: z.number().int().min(0),
  reason: z.string(),
  /** 导出的业务参数（一个对象）；没有是 null。 */
  params: z.record(z.string(), z.unknown()).nullable(),
  createdById: uuid.nullable(),
  attempt: z.number().int().min(1),
  createdAt: datetime,
  startedAt: datetime.nullable(),
  finishedAt: datetime.nullable(),
  serverName: z.string(),
});
export type DataJobShape = z.output<typeof dataJobSchema>;

// ---- 查询串、路径参数：都是严格对象，路径参数都是编号 ----

export const listDataJobsQuery = z.strictObject({
  limit: z.coerce.number().int().min(0).max(SETTLED_LIMIT_MAX).optional(),
});
export const projectIdParams = z.strictObject({ projectId: uuid });
export const dataJobParams = z.strictObject({ dataJobId: uuid });

// ---- 回应 ----

export const dataJobListSchema = z.strictObject({ dataJobs: z.array(dataJobSchema) });
export const singleDataJobSchema = z.strictObject({ dataJob: dataJobSchema });
