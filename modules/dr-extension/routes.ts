import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  drConflictBodySchema,
  drRunDetailSchema,
  drRunListSchema,
  drRunParamsSchema,
  drStatusSchema,
  extensionCapabilitiesSchema,
  listDrRunsQuerySchema,
  startDrRunRequestSchema,
  startDrRunResponseSchema,
  uptimeStatusQuerySchema,
  uptimeStatusSchema,
} from "./schemas.ts";

/**
 * 异地容灾与外部存活监控定制扩展六条路由声明（规格 DR-01..DR-03；设计 P6 §2.1）。
 * 纯数据声明，只依赖 @nexus/http-kit 与 schemas.ts，生成契约时不起数据库（铁律 5）。
 * 六条均为 admin 级别 + cookieSession，严禁按回环免鉴权。
 */

const EXTENSIONS = `${API_PREFIX}/extensions`;
const DR = `${API_PREFIX}/dr`;

export const getExtensionCapabilitiesRoute = route("admin", {
  method: "get",
  path: `${EXTENSIONS}/capabilities`,
  operationId: "getExtensionCapabilities",
  summary: "查询定制扩展能力开关",
  description:
    "返回异地容灾与外部存活监控两项可选能力的启用状态与适配器标识。只读内存配置，零库查、零外网。",
  tags: ["dr-extension"],
  responses: {
    200: json(extensionCapabilitiesSchema, "扩展能力开关"),
    ...errors(401, 403, 500),
  },
});

export const getDrStatusRoute = route("admin", {
  method: "get",
  path: `${DR}/status`,
  operationId: "getDrStatus",
  summary: "异地容灾状态与新鲜度总览",
  description:
    "返回当前脱敏目标摘要、在途推送编号、最近成功/失败时刻、新鲜度告警以及是否有未推送的新备份产物。",
  tags: ["dr-extension"],
  responses: {
    200: json(drStatusSchema, "异地容灾状态总览"),
    ...errors(401, 403, 500),
  },
});

export const startDrRunRoute = route("admin", {
  method: "post",
  path: `${DR}/runs`,
  operationId: "startDrRun",
  summary: "手动发起异地容灾推云",
  description:
    "仅限管理员手动触发：校验存在可推送的工程保留备份产物后，在单事务内入账并发事件，立即回 202 并在后台异步推送；严禁上传平台本机 registry 快照。",
  tags: ["dr-extension"],
  request: {
    body: {
      required: false,
      content: { "application/json": { schema: startDrRunRequestSchema } },
    },
  },
  responses: {
    202: json(startDrRunResponseSchema, "已入账并在后台异步推送"),
    ...errors(400, 401, 403, 404),
    409: {
      description:
        "已有容灾推送正在进行（dr_already_running）或当前无可用工程保留备份产物（dr_no_artifacts）",
      content: { "application/json": { schema: drConflictBodySchema } },
    },
    ...errors(500),
  },
});

export const listDrRunsRoute = route("admin", {
  method: "get",
  path: `${DR}/runs`,
  operationId: "listDrRuns",
  summary: "异地容灾推送历史",
  description: "按开始时刻新的在前列出异地容灾推送记录，含完成进度、计数与已传字节数。",
  tags: ["dr-extension"],
  request: { query: listDrRunsQuerySchema },
  responses: {
    200: json(drRunListSchema, "异地容灾推送历史"),
    ...errors(400, 401, 403, 500),
  },
});

export const getDrRunRoute = route("admin", {
  method: "get",
  path: `${DR}/runs/{runId}`,
  operationId: "getDrRun",
  summary: "单次异地容灾推送详情",
  description: "返回单次异地容灾推送的实时或终态摘要以及逐项产物执行明细。",
  tags: ["dr-extension"],
  request: { params: drRunParamsSchema },
  responses: {
    200: json(drRunDetailSchema, "异地容灾推送详情与明细"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const getUptimeStatusRoute = route("admin", {
  method: "get",
  path: `${EXTENSIONS}/uptime/status`,
  operationId: "getUptimeStatus",
  summary: "外部存活监控状态卡",
  description:
    "经服务端只读拉取并带单飞合并、新鲜期与降级窗缓存返回外部存活监控项状态、24 小时可用率与延迟。",
  tags: ["dr-extension"],
  request: { query: uptimeStatusQuerySchema },
  responses: {
    200: json(uptimeStatusSchema, "外部存活监控状态"),
    ...errors(400, 401, 403, 500),
  },
});

export const drExtensionContract = {
  name: "dr-extension",
  routes: [
    getExtensionCapabilitiesRoute,
    getDrStatusRoute,
    startDrRunRoute,
    listDrRunsRoute,
    getDrRunRoute,
    getUptimeStatusRoute,
  ],
} as const;
