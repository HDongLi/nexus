import { z } from "zod";

/**
 * 兼容面九条的契约形状（设计 09「契约」的「兼容面九条」，2026-12-03 T-0089；规格「外部契约（兼容）」甲的表）。
 * **这是兼容契约，形状以旧契约为准**：键名、类型、必给与否一字不差；成功体多出来的键可以有，少的、改名的不行（规格 DJ-64）。
 * 这套式子冻结：页面一族怎么改都动不到它；要改兼容面，先改规格那一节。
 *
 * 必给与否照旧契约的读法：app、sid 没给、给了换不到的都是 404（「工程没登记」「会话不存在」），不另立 400——
 * 各工程的网页是按状态码分支的（规格 DJ-65）；所以它们在式子里是可省的，由处理函数回 404。
 * offset、size 不是非负整数是 400（式子拦）。
 */

const count = z.number().int().min(0);

/** 清单条目恰好十个键。 */
export const compatJobSchema = z.strictObject({
  id: z.number().int(),
  ts: z.string(),
  app: z.string(),
  filename: z.string(),
  kind: z.enum(["ingest", "export"]),
  size: count,
  status: z.enum(["queued", "running", "done", "failed", "canceled"]),
  progress: z.strictObject({
    phase: z.enum(["receiving", "queued", "ingesting", "exporting", "done", "ready"]),
    done: count,
    total: count,
  }),
  error: z.string(),
  note: z.string(),
});

// ---- 成功体 ----

export const compatCreatedSchema = z.strictObject({ ok: z.literal(true), job: count, size: count });
export const compatListSchema = z.strictObject({ jobs: z.array(compatJobSchema) });
export const compatEnqueuedSchema = z.strictObject({ ok: z.literal(true), job: count });
export const compatBeginSchema = z.strictObject({
  ok: z.literal(true),
  sid: z.string(),
  offset: count,
});
export const compatSizeSchema = z.strictObject({ ok: z.literal(true), size: count });
export const compatFinishedSchema = compatCreatedSchema;
export const compatAbortSchema = z.strictObject({ ok: z.literal(true) });

// ---- 查询串、路径参数 ----

/** 整包收件：app（工程短名）必给，filename 可省（缺省 upload.bin）。 */
export const compatCreateQuery = z.strictObject({
  app: z.string().optional(),
  filename: z.string().optional(),
});
export const compatListQuery = z.strictObject({
  app: z.string().optional(),
  limit: z.coerce.number().int().optional(),
});
export const compatEnqueueQuery = compatCreateQuery;
export const compatDownloadParams = z.strictObject({ job: z.string() });
export const compatBeginQuery = z.strictObject({
  app: z.string().optional(),
  filename: z.string().optional(),
  size: z.coerce.number().int().min(0).optional(),
});
export const compatSidQuery = z.strictObject({ sid: z.string().optional() });
export const compatAppendQuery = z.strictObject({
  sid: z.string().optional(),
  offset: z.coerce.number().int().min(0),
});
export const compatFinishQuery = z.strictObject({
  sid: z.string().optional(),
  size: z.coerce.number().int().min(0).optional(),
});

/** 导出的业务参数：一个 JSON 对象（至多 16 KiB 由处理函数核）。 */
export const compatParamsBody = z.record(z.string(), z.unknown());
