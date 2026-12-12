import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  createStalkerSubitemRequest,
  createStalkerSubitemResponse,
  getMarkovMetricsQuery,
  getMarkovMetricsResponse,
  getStalkerItemResponse,
  listMyBallQuery,
  listMyBallResponse,
  listOverdueQuery,
  listOverdueResponse,
  listStalkerItemsQuery,
  listStalkerItemsResponse,
  recordStalkerStepRequest,
  recordStalkerStepResponse,
  stalkerItemIdParam,
} from "./schemas.ts";

/**
 * 在途任务球权计分牌 6 条 HTTP 路由声明（2026-12-10 T-0120，铁律 1 & 5、设计 3A §3.4）。
 * 静态路径 my-ball、overdue、metrics、steps、items 严格排在参数路径 items/{itemId} 之前。
 * 2026-12-12 T-0135：加 POST items/{itemId}/subitems（第 7 条），注册在 GET items/{itemId} 之前。
 */

const BASE = `${API_PREFIX}/stalker`;
const TAG = ["stalker"];

export const listMyBallStalkerItemsRoute = route("user", {
  method: "get",
  path: `${BASE}/my-ball`,
  operationId: "listMyBallStalkerItems",
  summary: "查询待我接球与违约吹哨任务列表",
  description:
    "按系统管理员、工程管理员/协作者与意见提交人身份过滤当前球权归属或超期违约的在途追溯项及徽标计数。",
  tags: TAG,
  request: { query: listMyBallQuery },
  responses: {
    200: json(listMyBallResponse, "待我接球列表与统计计数"),
    ...errors(400, 401, 404, 500),
  },
});

export const listOverdueStalkerItemsRoute = route("user", {
  method: "get",
  path: `${BASE}/overdue`,
  operationId: "listOverdueStalkerItems",
  summary: "查询超期违约悬空榜",
  description:
    "列出当前处于 expired 违约态且尚未封存的在途任务，按违约时间升序排列并严格按两级管理员可见范围过滤。",
  tags: TAG,
  request: { query: listOverdueQuery },
  responses: {
    200: json(listOverdueResponse, "超期违约任务列表"),
    ...errors(400, 401, 404, 500),
  },
});

export const getStalkerMarkovMetricsRoute = route("user", {
  method: "get",
  path: `${BASE}/metrics`,
  operationId: "getStalkerMarkovMetrics",
  summary: "查询吸收马尔可夫实证可预测性指标",
  description:
    "在调用方可见范围内聚合 8×8 状态转移频次，求解基本矩阵 N=(I-Q)^(-1)、各在途态期望剩余步数与办结/违约吸收概率。",
  tags: TAG,
  request: { query: getMarkovMetricsQuery },
  responses: {
    200: json(getMarkovMetricsResponse, "吸收马尔可夫统计与预测指标"),
    ...errors(400, 401, 404, 500),
  },
});

export const recordStalkerStepRoute = route("user", {
  method: "post",
  path: `${BASE}/steps`,
  operationId: "recordStalkerStep",
  summary: "受控登记任务追溯矩阵步进",
  description:
    "显式扩展步进入口：经 @nexus/stalker 8×8 矩阵、方向切片与数值守卫校验推进状态；违反矩阵或守卫回 409 并携带 expectedNext。",
  tags: TAG,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: recordStalkerStepRequest } },
    },
  },
  responses: {
    201: json(recordStalkerStepResponse, "步进已记录"),
    200: json(recordStalkerStepResponse, "幂等键命中，返回既有状态"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const listStalkerItemsRoute = route("user", {
  method: "get",
  path: `${BASE}/items`,
  operationId: "listStalkerItems",
  summary: "查询工程在途与近期任务追溯列表",
  description: "按可见工程、状态与在途筛选查询追溯项列表；指定无编辑权限的工程回 404。",
  tags: TAG,
  request: { query: listStalkerItemsQuery },
  responses: {
    200: json(listStalkerItemsResponse, "任务追溯项列表"),
    ...errors(400, 401, 404, 500),
  },
});

export const createStalkerSubitemRoute = route("user", {
  method: "post",
  path: `${BASE}/items/{itemId}/subitems`,
  operationId: "createStalkerSubitem",
  summary: "在途父单派生子请示或子提问",
  description:
    "在非终态父单下开一张并发子单（request 或 query），父单矩阵态、球权与跳数不变，只把执行阶段挂成 awaiting_child；全部子单进 declare 后同事务自动恢复。按 (父单, idempotencyKey) 幂等。系统管理员或本工程研发编辑者可用；不可见回 404，只读回 403，父单已封存回 409。",
  tags: TAG,
  request: {
    params: stalkerItemIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: createStalkerSubitemRequest } },
    },
  },
  responses: {
    201: json(createStalkerSubitemResponse, "子单已开卷"),
    200: json(createStalkerSubitemResponse, "幂等键命中，返回既有子单"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const getStalkerItemRoute = route("user", {
  method: "get",
  path: `${BASE}/items/{itemId}`,
  operationId: "getStalkerItem",
  summary: "查询单条任务追溯详情与矩阵步进轨迹",
  description:
    "返回单条追溯项的五元组状态、按因果顺序排列的完整步进链、可见的父单与全部派生子单；不存在或无可见权回 404。",
  tags: TAG,
  request: { params: stalkerItemIdParam },
  responses: {
    200: json(getStalkerItemResponse, "追溯项详情与步进历史"),
    ...errors(400, 401, 404, 500),
  },
});

export const stalkerContract = {
  name: "stalker",
  routes: [
    listMyBallStalkerItemsRoute,
    listOverdueStalkerItemsRoute,
    getStalkerMarkovMetricsRoute,
    recordStalkerStepRoute,
    listStalkerItemsRoute,
    createStalkerSubitemRoute,
    getStalkerItemRoute,
  ],
} as const;
