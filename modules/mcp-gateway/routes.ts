import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { projectMcpGatewayRoutes } from "./routes-projects.ts";
import {
  catalogResponse,
  createGlobalMcpServerRequest,
  createSkillRequest,
  okResponse,
  serverIdParam,
  singleGlobalMcpServerResponse,
  singleGlobalSkillResponse,
  skillIdParam,
  updateGlobalMcpServerRequest,
  updateSkillRequest,
} from "./schemas.ts";

/**
 * 全局可信能力目录 7 条路由声明与 18 条管理面契约聚合（2026-12-11 T-0127，设计 §4 序号 1..18）。
 * 纯数据声明（铁律 5）：生成契约文档时零数据库依赖。
 */

const CATALOG_BASE = `${API_PREFIX}/mcp-gateway/catalog`;
const TAG = ["mcp-gateway"];

export const getMcpGatewayCatalogRoute = route("user", {
  method: "get",
  path: CATALOG_BASE,
  operationId: "getMcpGatewayCatalog",
  summary: "查询平台全局可信 Skill 与 MCP 目录",
  description:
    "供系统管理员与任一工程管理员读取平台全局可信 Skill 模板与全局 MCP 服务清单（仅含 hasSecret 与脱敏掩码 secretMask）。",
  tags: TAG,
  responses: {
    200: json(catalogResponse, "全局可信能力目录"),
    ...errors(401, 403, 500),
  },
});

export const createGlobalSkillRoute = route("admin", {
  method: "post",
  path: `${CATALOG_BASE}/skills`,
  operationId: "createGlobalSkill",
  summary: "新建全局可信 Skill 模板",
  description:
    "仅系统管理员可创建全平台可信 Skill 模板；正文经九类凭据同步扫描拦截硬编码私钥与令牌。",
  tags: TAG,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createSkillRequest } },
    },
  },
  responses: {
    201: json(singleGlobalSkillResponse, "已创建全局 Skill 模板"),
    ...errors(400, 401, 403, 409, 422, 500),
  },
});

export const updateGlobalSkillRoute = route("admin", {
  method: "patch",
  path: `${CATALOG_BASE}/skills/{skillId}`,
  operationId: "updateGlobalSkill",
  summary: "局部更新全局可信 Skill 模板",
  tags: TAG,
  request: {
    params: skillIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateSkillRequest } },
    },
  },
  responses: {
    200: json(singleGlobalSkillResponse, "更新后的全局 Skill 模板"),
    ...errors(400, 401, 403, 404, 409, 422, 500),
  },
});

export const deleteGlobalSkillRoute = route("admin", {
  method: "delete",
  path: `${CATALOG_BASE}/skills/{skillId}`,
  operationId: "deleteGlobalSkill",
  summary: "删除全局可信 Skill 模板",
  description: "删除全局 Skill 模板并自动级联移除各工程对其的勾选绑定。",
  tags: TAG,
  request: { params: skillIdParam },
  responses: {
    200: json(okResponse, "已删除"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const createGlobalMcpServerRoute = route("admin", {
  method: "post",
  path: `${CATALOG_BASE}/servers`,
  operationId: "createGlobalMcpServer",
  summary: "新建全局可信 MCP 服务",
  description:
    "仅系统管理员可登记全局远端 http MCP（含 AES-256-GCM 加密代持密钥与 SSRF 校验）或仅限本机常驻 OpenHands 会话注入的受控 stdio 声明。",
  tags: TAG,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createGlobalMcpServerRequest } },
    },
  },
  responses: {
    201: json(singleGlobalMcpServerResponse, "已创建全局 MCP 服务"),
    ...errors(400, 401, 403, 409, 500),
  },
});

export const updateGlobalMcpServerRoute = route("admin", {
  method: "patch",
  path: `${CATALOG_BASE}/servers/{serverId}`,
  operationId: "updateGlobalMcpServer",
  summary: "局部更新全局可信 MCP 服务",
  tags: TAG,
  request: {
    params: serverIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateGlobalMcpServerRequest } },
    },
  },
  responses: {
    200: json(singleGlobalMcpServerResponse, "更新后的全局 MCP 服务"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const deleteGlobalMcpServerRoute = route("admin", {
  method: "delete",
  path: `${CATALOG_BASE}/servers/{serverId}`,
  operationId: "deleteGlobalMcpServer",
  summary: "删除全局可信 MCP 服务",
  description: "删除全局 MCP 服务并自动级联移除各工程对其的勾选绑定。",
  tags: TAG,
  request: { params: serverIdParam },
  responses: {
    200: json(okResponse, "已删除"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const mcpGatewayContract = {
  name: "mcp-gateway",
  routes: [
    getMcpGatewayCatalogRoute,
    createGlobalSkillRoute,
    updateGlobalSkillRoute,
    deleteGlobalSkillRoute,
    createGlobalMcpServerRoute,
    updateGlobalMcpServerRoute,
    deleteGlobalMcpServerRoute,
    ...projectMcpGatewayRoutes,
  ],
} as const;
