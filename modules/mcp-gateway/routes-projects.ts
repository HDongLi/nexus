import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  createMcpGatewayTokenRequest,
  createProjectMcpServerRequest,
  createSkillRequest,
  issuedMcpGatewayTokenResponse,
  listMcpGatewayTokensResponse,
  okResponse,
  projectCapabilitiesResponse,
  projectIdParam,
  projectServerIdParam,
  projectSkillIdParam,
  projectTokenIdParam,
  setProjectBindingsRequest,
  singleProjectMcpServerResponse,
  singleProjectSkillResponse,
  updateProjectMcpServerRequest,
  updateSkillRequest,
} from "./schemas.ts";

/**
 * 工程级能力装配与 BYOA 网关令牌 11 条管理路由声明（2026-12-11 T-0127，设计 §4 序号 8..18）。
 * 纯数据声明（铁律 5）：全部声明为 user（挂 cookieSession），由用例层执行两级管理员门禁（不可编辑回 404，非两级管理员回 403）。
 */

const PROJ_BASE = `${API_PREFIX}/mcp-gateway/projects/{projectId}`;
const TAG = ["mcp-gateway"];

export const getProjectMcpCapabilitiesRoute = route("user", {
  method: "get",
  path: PROJ_BASE,
  operationId: "getProjectMcpCapabilities",
  summary: "查询工程已装配能力与最终生效快照",
  description:
    "返回指定工程已勾选的全局能力编号、工程专属 Skill 与远端 HTTP MCP 服务，以及合并覆盖后的最终生效能力快照（零明文密钥）。",
  tags: TAG,
  request: { params: projectIdParam },
  responses: {
    200: json(projectCapabilitiesResponse, "工程能力装配与生效快照"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const setProjectMcpBindingsRoute = route("user", {
  method: "put",
  path: `${PROJ_BASE}/bindings`,
  operationId: "setProjectMcpBindings",
  summary: "整体更新工程勾选的全局可信能力绑定",
  description:
    "幂等替换指定工程勾选启用的全局可信 Skill 与全局可信 MCP 服务编号集合，并返回最新生效快照。",
  tags: TAG,
  request: {
    params: projectIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: setProjectBindingsRequest } },
    },
  },
  responses: {
    200: json(projectCapabilitiesResponse, "更新绑定后的工程能力快照"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const createProjectSkillRoute = route("user", {
  method: "post",
  path: `${PROJ_BASE}/skills`,
  operationId: "createProjectSkill",
  summary: "新建工程专属 Skill（SKILL.md）",
  description:
    "由系统管理员或本工程管理员创建工程专属 SKILL.md 规约；经九类凭据同步扫描拦截硬编码私钥/令牌（422）。",
  tags: TAG,
  request: {
    params: projectIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: createSkillRequest } },
    },
  },
  responses: {
    201: json(singleProjectSkillResponse, "已创建工程专属 Skill"),
    ...errors(400, 401, 403, 404, 409, 422, 500),
  },
});

export const updateProjectSkillRoute = route("user", {
  method: "patch",
  path: `${PROJ_BASE}/skills/{skillId}`,
  operationId: "updateProjectSkill",
  summary: "局部更新工程专属 Skill",
  description:
    "修改工程专属 Skill 的短名、标题、描述、正文或启停状态；正文变更同样执行同步凭据安检。",
  tags: TAG,
  request: {
    params: projectSkillIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateSkillRequest } },
    },
  },
  responses: {
    200: json(singleProjectSkillResponse, "更新后的工程专属 Skill"),
    ...errors(400, 401, 403, 404, 409, 422, 500),
  },
});

export const deleteProjectSkillRoute = route("user", {
  method: "delete",
  path: `${PROJ_BASE}/skills/{skillId}`,
  operationId: "deleteProjectSkill",
  summary: "删除工程专属 Skill",
  tags: TAG,
  request: { params: projectSkillIdParam },
  responses: {
    200: json(okResponse, "已删除"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const createProjectMcpServerRoute = route("user", {
  method: "post",
  path: `${PROJ_BASE}/servers`,
  operationId: "createProjectMcpServer",
  summary: "新建工程专属远端 HTTP MCP 服务",
  description:
    "仅允许注册经 SSRF 校验的远端 http MCP 服务（严禁工程级 stdio），上游认证密钥以 AES-256-GCM 加密存储且绝不回传明文。",
  tags: TAG,
  request: {
    params: projectIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: createProjectMcpServerRequest } },
    },
  },
  responses: {
    201: json(singleProjectMcpServerResponse, "已创建工程远端 HTTP MCP 服务"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const updateProjectMcpServerRoute = route("user", {
  method: "patch",
  path: `${PROJ_BASE}/servers/{serverId}`,
  operationId: "updateProjectMcpServer",
  summary: "局部更新工程专属远端 HTTP MCP 服务",
  description:
    "修改工程远端 HTTP MCP 服务配置；secretValue 省略则保留原密文，传 null 或空串则清除密钥，传非空串则重新加密。",
  tags: TAG,
  request: {
    params: projectServerIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateProjectMcpServerRequest } },
    },
  },
  responses: {
    200: json(singleProjectMcpServerResponse, "更新后的工程远端 HTTP MCP 服务"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const deleteProjectMcpServerRoute = route("user", {
  method: "delete",
  path: `${PROJ_BASE}/servers/{serverId}`,
  operationId: "deleteProjectMcpServer",
  summary: "删除工程专属远端 HTTP MCP 服务",
  tags: TAG,
  request: { params: projectServerIdParam },
  responses: {
    200: json(okResponse, "已删除"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const listMcpGatewayTokensRoute = route("user", {
  method: "get",
  path: `${PROJ_BASE}/tokens`,
  operationId: "listMcpGatewayTokens",
  summary: "查询工程已签发的 BYOA 网关令牌清单",
  description:
    "按创建时间降序返回工程网关令牌元数据（含 12 位展示前缀与过期标志，绝不含明文或散列）。",
  tags: TAG,
  request: { params: projectIdParam },
  responses: {
    200: json(listMcpGatewayTokensResponse, "工程网关令牌清单"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const createMcpGatewayTokenRoute = route("user", {
  method: "post",
  path: `${PROJ_BASE}/tokens`,
  operationId: "createMcpGatewayToken",
  summary: "为工程签发作用域隔离的 BYOA 网关令牌",
  description:
    "生成一枚 nxgw_ + 256 位随机熵令牌，库内仅存 SHA-256 散列；完整明文 secret 仅本次 201 响应返回一次。",
  tags: TAG,
  request: {
    params: projectIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: createMcpGatewayTokenRequest } },
    },
  },
  responses: {
    201: json(issuedMcpGatewayTokenResponse, "已签发工程网关令牌与一次性明文"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const revokeMcpGatewayTokenRoute = route("user", {
  method: "delete",
  path: `${PROJ_BASE}/tokens/{tokenId}`,
  operationId: "revokeMcpGatewayToken",
  summary: "立即吊销工程 BYOA 网关令牌",
  tags: TAG,
  request: { params: projectTokenIdParam },
  responses: {
    200: json(okResponse, "已吊销"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const projectMcpGatewayRoutes = [
  getProjectMcpCapabilitiesRoute,
  setProjectMcpBindingsRoute,
  createProjectSkillRoute,
  updateProjectSkillRoute,
  deleteProjectSkillRoute,
  createProjectMcpServerRoute,
  updateProjectMcpServerRoute,
  deleteProjectMcpServerRoute,
  listMcpGatewayTokensRoute,
  createMcpGatewayTokenRoute,
  revokeMcpGatewayTokenRoute,
] as const;
