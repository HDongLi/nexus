import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { hallStatusSchema } from "./schemas.ts";

/**
 * 名人堂占位模块路由声明（2026-12-10 T-0119，设计 3B §2）。
 * 纯数据声明，仅依赖 @nexus/http-kit 与纯 zod Schema，生成契约时不起数据库（铁律 5）。
 */

export const getHallStatusRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/hall/status`,
  operationId: "getHallStatus",
  summary: "查询名人堂模块占位状态",
  description: "返回名人堂规划占位状态（all / dev / prod 部署面均只读可查，无数据库写副作用）。",
  tags: ["hall"],
  responses: {
    200: json(hallStatusSchema, "名人堂占位状态"),
    ...errors(401, 500),
  },
});

export const hallContract = {
  name: "hall",
  routes: [getHallStatusRoute],
} as const;
