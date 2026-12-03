import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  beginUploadRequest,
  chunkAcceptedSchema,
  chunkQuery,
  failUploadRequest,
  finishedUploadSchema,
  finishUploadRequest,
  probeSchema,
  projectIdParams,
  requiredPathQuery,
  singleUploadSchema,
  uploadNotStartedSchema,
  uploadParams,
  uploadStartedSchema,
} from "./schemas.ts";

/**
 * 上传的五条路由声明（设计 10「契约」的路由表第 14 到 18 条，规格 PD-11 到 PD-24；2026-12-03 T-0091）。
 * 只有形状，没有行为（铁律 5）。字节直接落在最终位置上，不经过暂存；断点就是盘上已经落下的那一段。
 */

const BASE = `${API_PREFIX}/projects/{projectId}/docs`;
const UPLOADS = `${BASE}/uploads`;
const MEMBER = `${UPLOADS}/{uploadId}`;

export const probeDocUploadRoute = route("user", {
  method: "get",
  path: UPLOADS,
  operationId: "probeDocUpload",
  summary: "探测",
  description:
    "这个路径上盘上已有的字节数，没有文件是 0。什么都不建，不碰上传记录。路径是文件夹 400。",
  tags: ["project-docs"],
  request: { params: projectIdParams, query: requiredPathQuery },
  responses: {
    200: json(probeSchema, "盘上字节数"),
    ...errors(400, 401, 404, 500),
  },
});

export const beginDocUploadRoute = route("user", {
  method: "post",
  path: UPLOADS,
  operationId: "beginDocUpload",
  summary: "开传",
  description:
    "盘上是空的（或带了 overwrite）：开一条上传中的记录，201，offset 是 0。盘上已有字节且是同一次上传的断点：200 续传（conflict 假），offset 是盘上字节数。其余情形 200 冲突（conflict 真、upload 是 null）：不开记录，盘上不动，交给人选。",
  tags: ["project-docs"],
  request: {
    params: projectIdParams,
    body: { required: true, content: { "application/json": { schema: beginUploadRequest } } },
  },
  responses: {
    201: json(uploadStartedSchema, "新开了一条上传记录"),
    200: json(uploadNotStartedSchema, "续传或冲突"),
    ...errors(400, 401, 403, 404, 500),
  },
});

/**
 * 一片的原始字节：请求体是 application/octet-stream，不走表单——没有 multipart 的界和头，Content-Length 就是这一片的
 * 字节数，快门看得准；浏览器拿 File.slice() 切出的片段直接当请求体发。声明写成裸 JSON Schema，不用 zod 形状：
 * zod 形状会让框架挂上读整份请求体的校验中间件，整片就进了内存（同附件上传的理由）。
 */
const CHUNK_BODY = { type: "string", format: "binary" } as const;

export const appendDocUploadChunkRoute = route("user", {
  method: "post",
  path: `${MEMBER}/chunks`,
  operationId: "appendDocUploadChunk",
  summary: "追加一片",
  description:
    "请求体是这一片的原始字节，offset 是它在文件里的起点。盘上字节数等于 offset 才写，不等于 409（文案带盘上字节数，页面回探）。replace=1 且 offset 是 0：截掉旧的从头写。一片超过 16 MiB 413。父目录不在一并建出来。",
  tags: ["project-docs"],
  request: {
    params: uploadParams,
    query: chunkQuery,
    body: { required: true, content: { "application/octet-stream": { schema: CHUNK_BODY } } },
  },
  responses: {
    200: json(chunkAcceptedSchema, "盘上字节数"),
    ...errors(400, 401, 403, 404, 409, 413, 500),
  },
});

export const finishDocUploadRoute = route("user", {
  method: "post",
  path: `${MEMBER}/finish`,
  operationId: "finishDocUpload",
  summary: "收口",
  description:
    "核对盘上字节数和申报长度（或这里给的 size）：对上了置完成、发事件；不等 409、记录置失败，盘上留着。记录不存在或已经不是上传中 404。",
  tags: ["project-docs"],
  request: {
    params: uploadParams,
    body: { required: true, content: { "application/json": { schema: finishUploadRequest } } },
  },
  responses: {
    200: json(finishedUploadSchema, "传完了"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const failDocUploadRoute = route("user", {
  method: "post",
  path: `${MEMBER}/fail`,
  operationId: "failDocUpload",
  summary: "放弃",
  description:
    "把记录置失败，原因取调用者给的，没给写「客户端放弃」；盘上的字节留着。记录不存在或已经不是上传中 404。",
  tags: ["project-docs"],
  request: {
    params: uploadParams,
    body: { required: true, content: { "application/json": { schema: failUploadRequest } } },
  },
  responses: {
    200: json(singleUploadSchema, "放弃后的记录"),
    ...errors(400, 401, 403, 404, 500),
  },
});
