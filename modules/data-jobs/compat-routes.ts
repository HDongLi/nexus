import { errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import {
  compatAbortSchema,
  compatAppendQuery,
  compatBeginQuery,
  compatBeginSchema,
  compatCreateQuery,
  compatCreatedSchema,
  compatDownloadParams,
  compatEnqueuedSchema,
  compatEnqueueQuery,
  compatFinishedSchema,
  compatListQuery,
  compatListSchema,
  compatParamsBody,
  compatSidQuery,
  compatSizeSchema,
  compatFinishQuery,
} from "./compat-schemas.ts";

/**
 * 兼容面九条的声明（设计 09「兼容面九条」，2026-12-03 T-0089；规格 DJ-63、DJ-65、DJ-67）。
 * 都挂在 /api/datajobs 下（没有 /v1），访问级别都是 user，鉴权只有会话 cookie（DJ-67）。路径模板里的参数名照旧契约写
 * （{job}、{id} 不改成编号的叫法）；操作名加 compat 前缀，免得和页面一族撞名。声明里只有形状，没有行为（铁律 5）。
 * 进接口文档：单独一个标签 data-jobs-compat（设计 09「兼容面进不进接口文档」）。
 */

const BASE = "/api/datajobs";
const CHUNK = `${BASE}/chunk`;

/** 整包收件的请求体是字节流：声明里写成 application/octet-stream（生成器只认 zod 的 schema，字符串就是文档里的二进制）。 */
const octetBody = (required: boolean) => ({
  required,
  content: { "application/octet-stream": { schema: z.string() } },
});
/** 文件流的回应。 */
const octetStream = (description: string) => ({
  description,
  content: { "application/octet-stream": { schema: z.string() } },
});

export const compatCreateDataJobRoute = route("user", {
  method: "post",
  path: BASE,
  operationId: "compatCreateDataJob",
  summary: "整包上传一个文件（兼容面）",
  description:
    "请求体是文件的原始字节，不是表单。先开一条导入工单，边收边落盘，收齐才回 { ok, job, size }；没收到申报的长度置失败、回 400。",
  tags: ["data-jobs-compat"],
  request: { query: compatCreateQuery, body: octetBody(false) },
  responses: {
    200: json(compatCreatedSchema, "收齐了"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const compatListDataJobsRoute = route("user", {
  method: "get",
  path: BASE,
  operationId: "compatListDataJobs",
  summary: "数据工单清单（兼容面）",
  description:
    "调用者看得见的工程下的工单，新的在前；limit 缺省 100，0 或负数回空。app 给了只回它的。",
  tags: ["data-jobs-compat"],
  request: { query: compatListQuery },
  responses: {
    200: json(compatListSchema, "工单"),
    ...errors(400, 401, 403, 404),
  },
});

export const compatEnqueueExportRoute = route("user", {
  method: "post",
  path: `${BASE}/export`,
  operationId: "compatEnqueueExport",
  summary: "请求导出（兼容面）",
  description:
    "请求体可以没有；有就是一个 JSON 对象（业务参数，至多 16 KiB，里面的 out_path、filename 由平台定、会被剥掉）。导出不在请求里做。",
  tags: ["data-jobs-compat"],
  request: {
    query: compatEnqueueQuery,
    body: { required: false, content: { "application/json": { schema: compatParamsBody } } },
  },
  responses: {
    200: json(compatEnqueuedSchema, "入队了"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const compatDownloadDataJobRoute = route("user", {
  method: "get",
  path: `${BASE}/{job}/download`,
  operationId: "compatDownloadDataJob",
  summary: "取走导出的成品（兼容面）",
  description: "可以带 Range。job 是整数编号，不是整数或没有这一条回 404。",
  tags: ["data-jobs-compat"],
  request: { params: compatDownloadParams },
  responses: {
    200: octetStream("整个文件"),
    206: octetStream("文件的一段"),
    ...errors(400, 401, 403, 404, 410, 416),
  },
});

export const compatBeginChunkSessionRoute = route("user", {
  method: "post",
  path: `${CHUNK}/begin`,
  operationId: "compatBeginChunkSession",
  summary: "开分片会话（兼容面）",
  description: "size 可以省或是 0（收口时不核）。",
  tags: ["data-jobs-compat"],
  request: { query: compatBeginQuery },
  responses: {
    200: json(compatBeginSchema, "会话开好了"),
    ...errors(400, 401, 403, 404),
  },
});

export const compatProbeChunkSessionRoute = route("user", {
  method: "get",
  path: CHUNK,
  operationId: "compatProbeChunkSession",
  summary: "探测会话已收多少（兼容面）",
  description: "会话不存在、已收口、已清扫一律 404。",
  tags: ["data-jobs-compat"],
  request: { query: compatSidQuery },
  responses: {
    200: json(compatSizeSchema, "已收的字节数"),
    ...errors(400, 401, 403, 404),
  },
});

export const compatAppendChunkRoute = route("user", {
  method: "post",
  path: CHUNK,
  operationId: "compatAppendChunk",
  summary: "追加一片（兼容面）",
  description:
    "请求体是这一片的原始字节，offset 是它在文件里的起点。盘上字节数等于 offset 才追加；不等回 409（回探后续传）；一片超过上限回 413。",
  tags: ["data-jobs-compat"],
  request: { query: compatAppendQuery, body: octetBody(false) },
  responses: {
    200: json(compatSizeSchema, "累计字节数"),
    ...errors(400, 401, 403, 404, 409, 413),
  },
});

export const compatFinishChunkSessionRoute = route("user", {
  method: "post",
  path: `${CHUNK}/finish`,
  operationId: "compatFinishChunkSession",
  summary: "收口（兼容面）",
  description: "size 可以省（用开会话时申报的）。对不上回 400，会话留着可以续传补齐后再收口。",
  tags: ["data-jobs-compat"],
  request: { query: compatFinishQuery },
  responses: {
    200: json(compatFinishedSchema, "收口了"),
    ...errors(400, 401, 403, 404),
  },
});

export const compatAbortChunkSessionRoute = route("user", {
  method: "post",
  path: `${CHUNK}/abort`,
  operationId: "compatAbortChunkSession",
  summary: "放弃会话（兼容面）",
  description: "立即删掉它的数据文件和登记。",
  tags: ["data-jobs-compat"],
  request: { query: compatSidQuery },
  responses: {
    200: json(compatAbortSchema, "放弃了"),
    ...errors(401, 403, 404),
  },
});

/** 兼容面的契约：九条，标签 data-jobs-compat。 */
export const dataJobsCompatContract = {
  name: "data-jobs-compat",
  routes: [
    compatCreateDataJobRoute,
    compatListDataJobsRoute,
    compatEnqueueExportRoute,
    compatDownloadDataJobRoute,
    compatBeginChunkSessionRoute,
    compatProbeChunkSessionRoute,
    compatAppendChunkRoute,
    compatFinishChunkSessionRoute,
    compatAbortChunkSessionRoute,
  ],
} as const;
