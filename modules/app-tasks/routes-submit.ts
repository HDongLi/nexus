import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { submitAppTaskRequest, submitAppTaskResponse } from "./schemas.ts";

/**
 * 托管应用任务投递数据面 1 条路由声明（AT-01、AT-10..AT-14，设计 P4，2026-12-07）。
 * 纯数据声明（铁律 5）：声明为 public（不挂 cookieSession），由夹在 accessGuard 与 jsonBodyGuard 之间的
 * appTasksSubmitGuard 先验 Authorization: Bearer 应用投递令牌（401 零读体），再经 hono/body-limit 限体（413）。
 */

const TAG = ["app-tasks-submit"];

export const submitAppTaskRoute = route("public", {
  method: "post",
  path: `${API_PREFIX}/app-tasks`,
  operationId: "submitAppTask",
  summary: "托管应用投递任务入队",
  description:
    "持 Authorization: Bearer 应用投递令牌向绑定工程的任务队列投递任务；自动过队列安检、按 dedupeKey 事务判重并唤醒派发器，仅返回最小 6 键回执。",
  tags: TAG,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: submitAppTaskRequest } },
    },
  },
  responses: {
    201: json(submitAppTaskResponse, "新任务已入队"),
    200: json(submitAppTaskResponse, "判重命中，返回既有在途任务的最小回执"),
    ...errors(400, 401, 403, 413, 422, 429, 500),
  },
});

export const appTasksSubmitContract = {
  name: "app-tasks-submit",
  routes: [submitAppTaskRoute],
} as const;
