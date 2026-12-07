import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  previewListResponse,
  previewLogQuery,
  previewLogResponse,
  previewStartRequest,
  projectIdParam,
  singlePreviewResponse,
  versionCheckResponse,
} from "./schemas.ts";

/**
 * 服务端预览中继模块 7 条 OpenAPI 路由纯数据声明（PR-01、PR-02，设计 D2，2026-12-07）。
 * 铁律 5：仅依赖 @nexus/http-kit 与 schemas.ts，生成契约时不起数据库。
 * 全部声明为 user（挂 cookieSession）；/preview/* 代理面不进 OpenAPI（同 /git/*）。
 */

const TAG = ["preview-relay"];
const PROJECT_PREVIEW = `${API_PREFIX}/projects/{projectId}/preview`;

export const listPreviewsRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/previews`,
  operationId: "listPreviews",
  summary: "查询当前用户可见工程的预览状态总览",
  description:
    "返回当前登录用户可见的全部工程的服务端开发预览实例状态，不含内部端口、进程号或路径。",
  tags: TAG,
  responses: {
    200: json(previewListResponse, "可见工程预览状态清单"),
    ...errors(401, 500),
  },
});

export const getProjectPreviewRoute = route("user", {
  method: "get",
  path: PROJECT_PREVIEW,
  operationId: "getProjectPreview",
  summary: "查询单个工程的预览实例状态",
  description: "返回指定工程的预览状态与同源入口路径；工程不存在或当前用户不可见一律回 404。",
  tags: TAG,
  request: { params: projectIdParam },
  responses: {
    200: json(singlePreviewResponse, "工程预览实例状态"),
    ...errors(400, 401, 404, 500),
  },
});

export const startProjectPreviewRoute = route("user", {
  method: "post",
  path: `${PROJECT_PREVIEW}/start`,
  operationId: "startProjectPreview",
  summary: "启动工程开发分支或活跃沙盒预览",
  description:
    "从默认分支 main 或指定活跃沙盒只读抽码并异步启动预览实例；新起管线立即回 202，同目标同提交已运行时幂等回 200。",
  tags: TAG,
  request: {
    params: projectIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: previewStartRequest } },
    },
  },
  responses: {
    200: json(singlePreviewResponse, "同目标同提交已处于运行态，幂等返回"),
    202: json(singlePreviewResponse, "已受理启动，后台正在拉起预览实例"),
    ...errors(400, 401, 404, 409, 422, 500, 503),
  },
});

export const stopProjectPreviewRoute = route("user", {
  method: "post",
  path: `${PROJECT_PREVIEW}/stop`,
  operationId: "stopProjectPreview",
  summary: "停止工程预览实例",
  description: "终止工程预览进程树并断开活跃 WebSocket 连接、释放回环端口；已停止时幂等回 200。",
  tags: TAG,
  request: { params: projectIdParam },
  responses: {
    200: json(singlePreviewResponse, "已停止的预览实例状态"),
    ...errors(400, 401, 404, 409, 500),
  },
});

export const restartProjectPreviewRoute = route("user", {
  method: "post",
  path: `${PROJECT_PREVIEW}/restart`,
  operationId: "restartProjectPreview",
  summary: "更新代码并重启工程预览实例",
  description:
    "若当前在跑则先优雅停旧进程，再重读目标分支或沙盒最新提交并异步重新抽码启动，立即回 202。",
  tags: TAG,
  request: {
    params: projectIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: previewStartRequest } },
    },
  },
  responses: {
    202: json(singlePreviewResponse, "已受理更新重启，后台正在重新拉起预览实例"),
    ...errors(400, 401, 404, 409, 422, 500, 503),
  },
});

export const checkProjectPreviewVersionRoute = route("user", {
  method: "post",
  path: `${PROJECT_PREVIEW}/version-check`,
  operationId: "checkProjectPreviewVersion",
  summary: "核对运行中预览是否落后于目标分支头",
  description: "只读检查目标引用最新提交并刷新 latestCommit 与 stale 标记，不修改裸仓或重启进程。",
  tags: TAG,
  request: { params: projectIdParam },
  responses: {
    200: json(versionCheckResponse, "预览实例状态与版本核对结果"),
    ...errors(400, 401, 404, 500),
  },
});

export const readProjectPreviewLogRoute = route("user", {
  method: "get",
  path: `${PROJECT_PREVIEW}/log`,
  operationId: "readProjectPreviewLog",
  summary: "异步尾读工程预览运行日志",
  description: "异步读取工程旋转日志末尾字节并对平台根路径做脱敏替换；尚未产生日志时返回空串。",
  tags: TAG,
  request: {
    params: projectIdParam,
    query: previewLogQuery,
  },
  responses: {
    200: json(previewLogResponse, "脱敏后的预览日志尾部内容"),
    ...errors(400, 401, 404, 500),
  },
});

export const previewRelayContract = {
  name: "preview-relay",
  routes: [
    listPreviewsRoute,
    getProjectPreviewRoute,
    startProjectPreviewRoute,
    stopProjectPreviewRoute,
    restartProjectPreviewRoute,
    checkProjectPreviewVersionRoute,
    readProjectPreviewLogRoute,
  ] as const,
};
