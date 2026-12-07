import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  backupAlreadyRunningBodySchema,
  backupArtifactListSchema,
  backupRunDetailSchema,
  backupRunListSchema,
  backupRunParams,
  backupStatusSchema,
  listBackupArtifactsQuery,
  listBackupRunsQuery,
  startBackupRequestSchema,
  startBackupResponseSchema,
} from "./schemas.ts";

/**
 * 备份模块五条路由声明（规格 BK-01..BK-04；设计 P3「契约」）。
 * 纯数据声明，只依赖 @nexus/http-kit 与 schemas.ts，生成契约时不起数据库（铁律 5）。
 * 五条均为 admin 级别，取消旧系统回环免鉴权例外（B-013）；不提供产物下载或删除路由（BK-01、BK-09）。
 */

const COLLECTION = `${API_PREFIX}/backups`;

export const getBackupStatusRoute = route("admin", {
  method: "get",
  path: `${COLLECTION}/status`,
  operationId: "getBackupStatus",
  summary: "备份总览与新鲜度状态",
  description:
    "返回每日定时计划、当前在跑编号、每条启用且已部署绑定的备份新鲜度与最近失败时刻、平台本机快照状态及陈旧/失败计数。只读库，不连服务器。",
  tags: ["backup"],
  responses: {
    200: json(backupStatusSchema, "备份状态总览"),
    ...errors(401, 403, 500),
  },
});

export const listBackupArtifactsRoute = route("admin", {
  method: "get",
  path: `${COLLECTION}/artifacts`,
  operationId: "listBackupArtifacts",
  summary: "备份产物清单",
  description:
    "按时间新的在前列出备份产物元数据（仅 basename，不含服务器路径）。默认只含 retained 产物，可按工程、服务器、绑定过滤。",
  tags: ["backup"],
  request: { query: listBackupArtifactsQuery },
  responses: {
    200: json(backupArtifactListSchema, "备份产物列表"),
    ...errors(400, 401, 403, 500),
  },
});

export const listBackupRunsRoute = route("admin", {
  method: "get",
  path: `${COLLECTION}/runs`,
  operationId: "listBackupRuns",
  summary: "备份运行历史",
  description: "按开始时刻新的在前列出备份运行记录，含成功/失败/跳过计数与总字节数。",
  tags: ["backup"],
  request: { query: listBackupRunsQuery },
  responses: {
    200: json(backupRunListSchema, "备份运行历史"),
    ...errors(400, 401, 403, 500),
  },
});

export const getBackupRunRoute = route("admin", {
  method: "get",
  path: `${COLLECTION}/runs/{runId}`,
  operationId: "getBackupRun",
  summary: "单次备份运行详情",
  description: "返回单次备份运行的顶层摘要及逐项执行明细（含平台人话失败/跳过原因）。",
  tags: ["backup"],
  request: { params: backupRunParams },
  responses: {
    200: json(backupRunDetailSchema, "备份运行详情与明细"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const startBackupRunRoute = route("admin", {
  method: "post",
  path: `${COLLECTION}/run`,
  operationId: "startBackupRun",
  summary: "手动发起备份运行",
  description:
    "异步触发一次备份运行：在单事务内入账并发事件，立即回 202 并在后台执行。已有运行在途时回 409 backup_already_running 并附当前在跑编号。",
  tags: ["backup"],
  request: {
    body: {
      required: false,
      content: { "application/json": { schema: startBackupRequestSchema } },
    },
  },
  responses: {
    202: json(startBackupResponseSchema, "已入账并在后台开始执行"),
    ...errors(400, 401, 403, 404),
    409: {
      description: "已有备份运行正在进行；details.runningRunId 为当前在跑编号",
      content: { "application/json": { schema: backupAlreadyRunningBodySchema } },
    },
    ...errors(500),
  },
});

export const backupContract = {
  name: "backup",
  routes: [
    getBackupStatusRoute,
    listBackupArtifactsRoute,
    listBackupRunsRoute,
    getBackupRunRoute,
    startBackupRunRoute,
  ],
} as const;
