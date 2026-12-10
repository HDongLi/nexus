import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";

/**
 * 两级管理员（工程管理员、Dev 协作者、Prod 访问控制）的七条路由声明（2026-12-10 T-0115，设计 2A §6.1）。
 * 纯数据文件：仅依赖 @nexus/http-kit 与 zod，生成契约时不起数据库（铁律 5）。
 *
 * 注册顺序铁律：listAdministeredProjectsRoute（GET /api/v1/projects/administered）在 routes.ts 与
 * index.ts 的 bindings 中必须排在 getProject（GET /api/v1/projects/{projectId}）之前，防静态段被 {projectId} 误截。
 */

const id = z.string().uuid();
const projectParams = z.strictObject({ projectId: id });

const uniqueUserIds = (max: number) =>
  z
    .array(id)
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, "用户编号有重复");

const uniqueGroupIds = (max: number) =>
  z
    .array(id)
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, "用户组编号有重复");

export const administeredProjectsResponse = z.strictObject({
  projectIds: z.array(id),
});

export const projectAdminsResponse = z.strictObject({
  projectId: id,
  userIds: z.array(id),
});

export const setProjectAdminsRequest = z.strictObject({
  userIds: z
    .array(id)
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, "用户编号有重复"),
});

export const projectCollaboratorsResponse = z.strictObject({
  projectId: id,
  adminUserIds: z.array(id),
  editorUserIds: z.array(id),
});

export const setProjectCollaboratorsRequest = z.strictObject({
  userIds: uniqueUserIds(500),
});

export const availableGroupSummarySchema = z.strictObject({
  id,
  name: z.string(),
  memberCount: z.number().int().min(0),
});

export const projectAccessResponse = z.strictObject({
  projectId: id,
  groupIds: z.array(id),
  userIds: z.array(id),
  availableGroups: z.array(availableGroupSummarySchema),
});

export const setProjectAccessRequest = z.strictObject({
  groupIds: uniqueGroupIds(200),
  userIds: uniqueUserIds(500),
});

export const setProjectAccessResponse = z.strictObject({
  projectId: id,
  groupIds: z.array(id),
  userIds: z.array(id),
});

export const listAdministeredProjectsRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects/administered`,
  operationId: "listAdministeredProjects",
  summary: "当前用户管辖的工程编号清单",
  description:
    "返回当前已登录用户直接担任工程管理员（role = admin）的工程编号列表，按编号升序。前端据此无 403 探测地判定治理入口显隐。",
  tags: ["projects"],
  responses: {
    200: json(administeredProjectsResponse, "当前用户担任工程管理员的工程编号"),
    ...errors(401, 500),
  },
});

export const getProjectAdminsRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects/{projectId}/admins`,
  operationId: "getProjectAdmins",
  summary: "查看工程管理员名单",
  description: "仅系统管理员与本工程管理员可查看；工程不可见回 404，可见但非本工程管理员回 403。",
  tags: ["projects"],
  request: { params: projectParams },
  responses: {
    200: json(projectAdminsResponse, "本工程的工程管理员账号编号"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const setProjectAdminsRoute = route("admin", {
  method: "put",
  path: `${API_PREFIX}/projects/{projectId}/admins`,
  operationId: "setProjectAdmins",
  summary: "指派或移交工程管理员",
  description:
    "仅系统管理员可操作。至少保留 1 名工程管理员（上限 100 名，无重复 UUID），任一用户不存在回 400，工程不存在回 404。",
  tags: ["projects"],
  request: {
    params: projectParams,
    body: { required: true, content: { "application/json": { schema: setProjectAdminsRequest } } },
  },
  responses: {
    200: json(projectAdminsResponse, "更新后的工程管理员账号编号"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const getProjectCollaboratorsRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects/{projectId}/collaborators`,
  operationId: "getProjectCollaborators",
  summary: "查看工程研发协作者名单",
  description:
    "仅在 all 与 dev 面挂载（prod 回 404）。系统管理员或本工程管理员可查看工程管理员与研发协作者列表。",
  tags: ["projects"],
  request: { params: projectParams },
  responses: {
    200: json(projectCollaboratorsResponse, "本工程的工程管理员与研发协作者账号编号"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const setProjectCollaboratorsRoute = route("user", {
  method: "put",
  path: `${API_PREFIX}/projects/{projectId}/collaborators`,
  operationId: "setProjectCollaborators",
  summary: "整体替换工程研发协作者名单",
  description:
    "仅在 all 与 dev 面挂载（prod 回 404）。系统管理员或本工程管理员可更新 role = editor 集合；已在 adminUserIds 中的用户自动保留工程管理员身份并剔除重复。",
  tags: ["projects"],
  request: {
    params: projectParams,
    body: {
      required: true,
      content: { "application/json": { schema: setProjectCollaboratorsRequest } },
    },
  },
  responses: {
    200: json(projectCollaboratorsResponse, "更新后的工程管理员与研发协作者账号编号"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const getProjectAccessRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects/{projectId}/access`,
  operationId: "getProjectAccess",
  summary: "查看工程生产访问授权名单",
  description:
    "仅在 all 与 prod 面挂载（dev 回 404）。系统管理员或本工程管理员可查看本工程绑定的访问用户组、直接访问用户（role = viewer）及全站可选用户组摘要。",
  tags: ["projects"],
  request: { params: projectParams },
  responses: {
    200: json(projectAccessResponse, "本工程的访问用户组、直接访问用户与可选用户组摘要"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const setProjectAccessRoute = route("user", {
  method: "put",
  path: `${API_PREFIX}/projects/{projectId}/access`,
  operationId: "setProjectAccess",
  summary: "整体替换工程生产访问授权名单",
  description:
    "仅在 all 与 prod 面挂载（dev 回 404）。系统管理员或本工程管理员可原子替换本工程的访问用户组与直接访问用户（role = viewer），实时驱动应用大厅与单点验票。",
  tags: ["projects"],
  request: {
    params: projectParams,
    body: { required: true, content: { "application/json": { schema: setProjectAccessRequest } } },
  },
  responses: {
    200: json(setProjectAccessResponse, "更新后的工程访问用户组与直接访问用户"),
    ...errors(400, 401, 403, 404, 500),
  },
});
