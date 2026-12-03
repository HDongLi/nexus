import { z } from "zod";

/**
 * 接口上的形状（规格「几样形状」和路由表，2026-12-03 T-0091；设计 10「契约」）。只有形状，没有行为；
 * 路由声明（routes.ts、upload-routes.ts）从这里取，生成契约文档时不起数据库（铁律 5）。
 * 请求体和查询串都是 strictObject：多一个键 400 invalid_request（规格 PD-02）。
 */

const id = z.string().uuid();
/** 字节数、件数：非负整数。JSON 里给了 1.5、负数、字符串都过不了形状这一层。 */
const count = z.number().int().min(0);
/** 路径类的字段只在形状层查「是字符串、至多 4096 个码点」；PD-07、PD-08 的规则由用例判（回 project_docs_path_invalid）。 */
const PATH_MAX_CODE_POINTS = 4096;
const pathText = z.string().max(PATH_MAX_CODE_POINTS);

/** `Entry` 恰好七个键（规格「几样形状」）。path 是相对路径；size 文件夹是 0；mimeType 文件夹是空串。 */
export const entrySchema = z.strictObject({
  path: z.string(),
  name: z.string(),
  kind: z.enum(["directory", "file"]),
  size: count,
  modifiedAt: z.iso.datetime(),
  mimeType: z.string(),
  hasChildren: z.boolean(),
});
export type EntryShape = z.output<typeof entrySchema>;

/** `UploadRecord` 恰好十个键；finishedAt 没有是 null（规格 2026-12-03 勘误）。 */
export const uploadRecordSchema = z.strictObject({
  id,
  projectId: id,
  path: z.string(),
  declaredBytes: count,
  receivedBytes: count,
  status: z.enum(["uploading", "done", "failed", "canceled"]),
  reason: z.string(),
  createdById: id,
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
});
export type UploadRecordShape = z.output<typeof uploadRecordSchema>;

// ---- 路径参数、查询串 ----

export const projectIdParams = z.strictObject({ projectId: id });
export const uploadParams = z.strictObject({ projectId: id, uploadId: id });

/** 列目录、子文件夹：path 省略或空串是文档根。 */
export const optionalPathQuery = z.strictObject({ path: pathText.optional() });
/** 下载、读文本、探测：path 必给。空串过形状这一层，由用例回 project_docs_path_invalid（规格 PD-07 的「空串只列目录时合法」）。 */
export const requiredPathQuery = z.strictObject({ path: pathText });
/** 搜索：q 必给，可以是空串（空词回空）。 */
export const searchQuery = z.strictObject({ q: z.string() });
/**
 * 查询串里的非负整数：查询串本来就是字符串，先按「全是数字」收、再转成数、再查是非负的安全整数。
 * 不用 z.coerce.number：它把 null 和空串都收成 0（`?offset=` 成了合法的 0），契约里也会被写成可省可空（2026-12-03 实测生成器）。
 */
const queryStringCount = z
  .string()
  .regex(/^\d+$/, "要是非负整数")
  .transform(Number)
  .pipe(z.number().int().min(0));

/** 追加一片：offset 必给、非负整数；replace 只认 1（别的值 400）。 */
export const chunkQuery = z.strictObject({
  offset: queryStringCount,
  replace: z.literal("1").optional(),
});

// ---- 请求体 ----

export const createDirectoryRequest = z.strictObject({ path: pathText });
export const createFileRequest = z.strictObject({ path: pathText });
export const renameEntryRequest = z.strictObject({ path: pathText, name: pathText });
/** destination 可省：省略就是文档根（设计 10 裁决 8）。 */
export const destinationRequest = z.strictObject({
  path: pathText,
  destination: pathText.optional(),
});
export const writeContentRequest = z.strictObject({ path: pathText, content: z.string() });
export const beginUploadRequest = z.strictObject({
  path: pathText,
  size: count,
  overwrite: z.boolean().optional(),
});
/** 收口要比的长度可省，没给用开传申报的（规格 PD-20 勘误）。 */
export const finishUploadRequest = z.strictObject({ size: count.optional() });
/** 放弃时调用者给的原因，至多 200 个码点。 */
export const failUploadRequest = z.strictObject({ error: z.string().max(200).optional() });

// ---- 回应 ----

export const entryListSchema = z.strictObject({
  entries: z.array(entrySchema),
  truncated: z.boolean(),
});
export const folderListSchema = z.strictObject({ entries: z.array(entrySchema) });
export const singleEntrySchema = z.strictObject({ entry: entrySchema });
export const removedSchema = z.strictObject({
  removed: z.enum(["directory", "file"]),
  files: count,
  bytes: count,
});
export const contentSchema = z.strictObject({ path: z.string(), content: z.string() });
/** 只有这一条回应带位置（规格 PD-04）：工程目录在服务器上的路径。 */
export const locationSchema = z.strictObject({ location: z.string() });
export const probeSchema = z.strictObject({ size: count });
export const chunkAcceptedSchema = z.strictObject({ size: count });
export const finishedUploadSchema = z.strictObject({
  upload: uploadRecordSchema,
  entry: entrySchema,
});
export const singleUploadSchema = z.strictObject({ upload: uploadRecordSchema });

/** 开传新建的回应（201）：记录和从哪里接着传。 */
export const uploadStartedSchema = z.strictObject({ upload: uploadRecordSchema, offset: count });

/**
 * 开传没有新建的回应（200），按 conflict 分两支（设计 10「契约」）：
 * 冲突是 `{ upload: null, conflict: true, size }`；续传是 `{ upload, conflict: false, size, offset }`。
 */
export const uploadNotStartedSchema = z.discriminatedUnion("conflict", [
  z.strictObject({ upload: z.null(), conflict: z.literal(true), size: count }),
  z.strictObject({
    upload: uploadRecordSchema,
    conflict: z.literal(false),
    size: count,
    offset: count,
  }),
]);
