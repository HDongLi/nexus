import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import {
  inspectionConfigSchema,
  inspectionStatusSchema,
  selftestSchema,
  updateInspectionConfigRequest,
} from "./schemas.ts";

/**
 * 安检的三条路由的声明（设计 12「契约」的路由表，规格 IN-01；2026-12-03 T-0095）。只有形状，没有行为：
 * 生成契约文档时只读声明，不起数据库（铁律 5）。这条文件只依赖 @nexus/http-kit、zod 和 schemas.ts（纯形状）。
 *
 * 三条都是 admin：非管理员被访问闸拦在处理函数之前（403 auth_forbidden），处理函数里不再判（规格 IN-05）。
 * 这一片不新增错误码（IN-04）：形状不合 400 invalid_request；没登录 401；不是管理员 403；读配置失败、写入失败 500（应用的错误处理器回）。
 * 自检不成功不是请求失败：200，passed 是假。
 * 归这一片的旧路径（/api/security/status、config、selftest）不保留（IN-03）：不在 /api/v1 下，访问闸对没有声明的路径本来就回 404。
 */

const BASE = `${API_PREFIX}/inspection`;

export const getInspectionStatusRoute = route("admin", {
  method: "get",
  path: `${BASE}/status`,
  operationId: "getInspectionStatus",
  summary: "安检的状态",
  description:
    "管理员专用：配置的五项原样、模型层的凭据配没配、探活结果（上一次探活的时刻和自报的引擎名）、最近一次没答上、最近 30 条记录（新的在前，只有类型、次数、时刻和工程，没有正文）。只读库和进程里的状态，不探模型层、不发请求。响应里不出凭据。",
  tags: ["inspection"],
  responses: {
    200: json(z.strictObject({ status: inspectionStatusSchema }), "此刻的状态"),
    ...errors(401, 403, 500),
  },
});

export const updateInspectionConfigRoute = route("admin", {
  method: "patch",
  path: `${BASE}/config`,
  operationId: "updateInspectionConfig",
  summary: "改安检的配置",
  description:
    "只改请求里带了的键（model 里也只改带了的），至少带一个；值真变了才写库、发事件，和原来一样也回 200（不写不发）。下一条消息就按新配置处置，不用重启；改了模型层的开关或地址会立刻探活一次。请求体是严格对象，多一个键（mode、凭据、模型名）400。凭据不在这里改：放在运行平台那个账号的环境变量里。",
  tags: ["inspection"],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: updateInspectionConfigRequest } },
    },
  },
  responses: {
    200: json(z.strictObject({ config: inspectionConfigSchema }), "改好了，或者什么都没变"),
    ...errors(400, 401, 403, 500),
  },
});

export const runInspectionSelftestRoute = route("admin", {
  method: "post",
  path: `${BASE}/selftest`,
  operationId: "runInspectionSelftest",
  summary: "自检",
  description:
    "两条内置样例过规则层本身：一条带编造凭据的必须命中并脱敏，一条正常的配置讨论必须原样。闸关着时照样跑、结果照旧（响应里带闸开着没有）。不调模型层、不写库，发一条自检事件。不通过不是请求失败：passed 是假。没有请求体。",
  tags: ["inspection"],
  responses: {
    200: json(z.strictObject({ selftest: selftestSchema }), "自检结果"),
    ...errors(401, 403, 500),
  },
});

/** 契约文档需要的全部内容：三条声明，访问级别各自带着。 */
export const inspectionContract = {
  name: "inspection",
  routes: [getInspectionStatusRoute, updateInspectionConfigRoute, runInspectionSelftestRoute],
} as const;
