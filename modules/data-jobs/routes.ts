import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import {
  dataJobListSchema,
  dataJobParams,
  projectIdParams,
  listDataJobsQuery,
  singleDataJobSchema,
} from "./schemas.ts";

/**
 * 页面一族的五条路由声明（设计 09「契约」的「页面一族」；规格 DJ-01）。只有形状，没有行为：
 * 生成契约文档时只读声明，不起数据库（铁律 5）。访问级别全部 user（看不看得见只问工程模块，规格 DJ-04、DJ-59）。
 * 收件、导出入队、分片会话五条只在兼容面上（compat-routes.ts）。
 */

const PROJECT_JOBS = `${API_PREFIX}/projects/{projectId}/data-jobs`;
const JOB = `${API_PREFIX}/data-jobs/{dataJobId}`;

/** 清单：在途的全部在前（排队按入队先后、其后在跑的），其后最近 limit 条已收场的、新的在前。看不见的工程回 404。 */
export const listDataJobsRoute = route("user", {
  method: "get",
  path: PROJECT_JOBS,
  operationId: "listDataJobs",
  summary: "数据工单清单",
  description:
    "这个工程的数据工单：在途的全部在前（收件中、排队、在跑），其后是最近收场的 limit 条（缺省 50，至多 200）、新的在前。limit 给 0 只要在途的。看不见的工程回 404。",
  tags: ["data-jobs"],
  request: { params: projectIdParams, query: listDataJobsQuery },
  responses: {
    200: json(dataJobListSchema, "数据工单"),
    ...errors(400, 401, 404, 500),
  },
});

export const getDataJobRoute = route("user", {
  method: "get",
  path: JOB,
  operationId: "getDataJob",
  summary: "读一条数据工单",
  description: "看不见和不存在的回同一个 404。",
  tags: ["data-jobs"],
  request: { params: dataJobParams },
  responses: {
    200: json(singleDataJobSchema, "数据工单"),
    ...errors(400, 401, 404, 500),
  },
});

/** 取件：已完成的导出的成品，可以带 Range。 */
export const downloadDataJobRoute = route("user", {
  method: "get",
  path: `${JOB}/download`,
  operationId: "downloadDataJob",
  summary: "取走导出的成品",
  description:
    "只有已完成的导出有文件可取：别的回 409 data_jobs_not_ready。文件一块一块地回（application/octet-stream），带 Range 时 206，起点超出文件大小回 416 data_jobs_range_not_satisfiable；文件已被清扫回 410 data_jobs_artifact_gone。文件名在 Content-Disposition 里（RFC 5987）。",
  tags: ["data-jobs"],
  request: { params: dataJobParams },
  responses: {
    200: {
      description: "整个文件",
      content: { "application/octet-stream": { schema: z.string() } },
    },
    206: {
      description: "文件的一段",
      content: { "application/octet-stream": { schema: z.string() } },
    },
    ...errors(400, 401, 404, 409, 410, 416, 500),
  },
});

export const cancelDataJobRoute = route("user", {
  method: "post",
  path: `${JOB}/cancel`,
  operationId: "cancelDataJob",
  summary: "取消数据工单",
  description:
    "只对收件中和排队的：立刻置已取消、删掉暂存里的文件、不再派。在跑的回 409 data_jobs_not_cancellable（工程正在处理，等它收场），已收场的回同一个码。没有请求体。",
  tags: ["data-jobs"],
  request: { params: dataJobParams },
  responses: {
    200: json(singleDataJobSchema, "已取消"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const retryDataJobRoute = route("user", {
  method: "post",
  path: `${JOB}/retry`,
  operationId: "retryDataJob",
  summary: "重试数据工单",
  description:
    "只对失败和已取消的：回到排队，尝试次数加一，下一次派工走和第一次一样的流程。别的状态回 409 data_jobs_not_retryable；导入的暂存文件已被清理回 409 data_jobs_staging_gone。没有请求体。",
  tags: ["data-jobs"],
  request: { params: dataJobParams },
  responses: {
    200: json(singleDataJobSchema, "回到排队了"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

/** 契约文档需要的全部内容：五条声明，访问级别各自带着；标签是 data-jobs。 */
export const dataJobsContract = {
  name: "data-jobs",
  routes: [
    listDataJobsRoute,
    getDataJobRoute,
    downloadDataJobRoute,
    cancelDataJobRoute,
    retryDataJobRoute,
  ],
} as const;
