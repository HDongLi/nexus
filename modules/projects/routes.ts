import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import {
  getProjectAccessRoute,
  getProjectAdminsRoute,
  getProjectCollaboratorsRoute,
  listAdministeredProjectsRoute,
  setProjectAccessRoute,
  setProjectAdminsRoute,
  setProjectCollaboratorsRoute,
} from "./acl-routes.ts";
import { DELETE_BLOCKERS } from "./codes.ts";
import { AVATAR_RULE, avatarAccepted, DISPLAY_NAME_RULE, displayNameAccepted } from "./names.ts";
import { SLUG_PATTERN, SLUG_RULE } from "./slug.ts";

/**
 * 这个模块的路由声明。只有形状，没有行为：生成契约文档时只读这一个文件，不起数据库。
 *
 * 五条路由，访问级别都是 user（规格 P-01；删除是 2026-12-02 加的第五条，P-39）：新建不看是不是管理员，
 * 登录了就能建（规格 P-14）；谁能删在用例里判（P-39）。旧的 /api/projects/* 路径不保留，打到那儿一律 404（规格 P-03）。
 * 这里只多依赖三个纯数据的文件（slug.ts、names.ts、codes.ts）：契约和用例校验的是同一条规则，不抄第二遍。
 */

const id = z.string().uuid();

/** 按原样收，不去空白、不改大小写（规格 P-13）。式子写进契约，读契约的人一眼看得到。 */
const slug = z.string().regex(SLUG_PATTERN, SLUG_RULE);

/** 去掉首尾空白后 0 到 40 个码点，不含控制字符；空串表示没有（规格 P-27）。 */
const displayName = z
  .string()
  .describe(DISPLAY_NAME_RULE)
  .refine(displayNameAccepted, { message: DISPLAY_NAME_RULE });

/** 去掉首尾空白后 0 到 2 个码点，不含空白和控制字符；空串表示没有（规格 P-28）。 */
const avatar = z.string().describe(AVATAR_RULE).refine(avatarAccepted, { message: AVATAR_RULE });

/** 恰好七个键，都是字符串；时间是带时区的 ISO 8601（规格「路由与总则」）。 */
export const projectSchema = z.strictObject({
  id,
  slug,
  displayName: z.string(),
  avatar: z.string(),
  /** 创建者的账号编号。 */
  createdById: id,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

/** 记录加默认分支最新一次提交（规格 P-25）。 */
export const projectDetailSchema = projectSchema.extend({
  head: z.strictObject({
    commitId: z.string().min(1),
    committedAt: z.iso.datetime(),
    subject: z.string(),
  }),
});

export const createProjectRequest = z.strictObject({
  slug,
  displayName: displayName.optional(),
  avatar: avatar.optional(),
});

/** 至少带一个；带了 slug 或别的键一律 400（规格 P-32、P-02）。 */
export const updateProjectRequest = z
  .strictObject({ displayName: displayName.optional(), avatar: avatar.optional() })
  .refine((body) => body.displayName !== undefined || body.avatar !== undefined, {
    message: "显示名和头像字至少带一个",
  });

const projectParams = z.strictObject({ projectId: id });

const single = z.strictObject({ project: projectSchema });

export const listRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects`,
  operationId: "listProjects",
  summary: "工程清单",
  description: "只回当前登录的人看得见的工程，新的在前。只读记录，不跑 git。",
  tags: ["projects"],
  responses: {
    200: json(z.strictObject({ projects: z.array(projectSchema) }), "看得见的工程，新的在前"),
    ...errors(401, 500),
  },
});

export const createRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/projects`,
  operationId: "createProject",
  summary: "新建工程",
  description:
    "登录了就能建。建成时平台已经建好裸仓库并做了初始提交，默认分支是 main。短名全平台唯一，建后不改。",
  tags: ["projects"],
  request: {
    body: { required: true, content: { "application/json": { schema: createProjectRequest } } },
  },
  responses: {
    201: json(single, "建成了，仓库已可用"),
    ...errors(400, 401, 403, 409, 500),
  },
});

export const detailRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects/{projectId}`,
  operationId: "getProject",
  summary: "工程详情",
  description: "记录，加默认分支最新一次提交。看不见和不存在回得一样，都是 404。",
  tags: ["projects"],
  request: { params: projectParams },
  responses: {
    200: json(z.strictObject({ project: projectDetailSchema }), "工程和它的最新提交"),
    ...errors(401, 404, 500),
  },
});

export const updateRoute = route("user", {
  method: "patch",
  path: `${API_PREFIX}/projects/{projectId}`,
  operationId: "updateProject",
  summary: "改显示名和头像字",
  description:
    "只有创建者和管理员能改。显示名和头像字至少带一个，空串就是清除。和原来一样也回 200，这时什么都没动。",
  tags: ["projects"],
  request: {
    params: projectParams,
    body: { required: true, content: { "application/json": { schema: updateProjectRequest } } },
  },
  responses: {
    200: json(single, "改好了"),
    ...errors(400, 401, 403, 404, 500),
  },
});

/** 删除成功的样子（规格 P-39）。 */
const okSchema = z.strictObject({ ok: z.literal(true) });

/** 删除被挡的几种情形（规格 P-41）：五个值之一构成的数组，至少一项。 */
export const deleteBlockerSchema = z.enum(DELETE_BLOCKERS);

/**
 * 409 的形状（规格 P-41，设计 08「契约」）：details.reasons 列出全部挡着的情形，页面照它逐条说，不靠拆句子。
 * 写进契约，生成的客户端就带类型（同身份模块 429 的 retryAfterSeconds）。
 */
const blockedBody = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    requestId: z.string().min(1),
    details: z.strictObject({ reasons: z.array(deleteBlockerSchema).min(1) }),
  }),
});

export const deleteRoute = route("user", {
  method: "delete",
  path: `${API_PREFIX}/projects/{projectId}`,
  operationId: "deleteProject",
  summary: "删除工程",
  description:
    "只有创建者和管理员能删。删掉记录、仓库（全部提交和分支）、可见性关系和停用的发布绑定，短名随之释放；" +
    "会话的记录和发布历史留着。有在役的沙盒、没结束的会话、没收场的队列任务、启用中的发布绑定或没结束的发布时回 409，" +
    "details.reasons 说清是哪几种。再删一次回 404。",
  tags: ["projects"],
  request: { params: projectParams },
  responses: {
    200: json(okSchema, "删掉了"),
    ...errors(400, 401, 403, 404),
    409: {
      description: "有挡着的情形；details.reasons 列出是哪几种",
      content: { "application/json": { schema: blockedBody } },
    },
    ...errors(500),
  },
});

/**
 * 一个组的可见工程那两条（人员规格 G-01、G-31，2026-11-28）：关系表是这个模块的，路由也归它，
 * 路径跟着用户组走。都是 admin：改的是「谁看得见」，是管理员的活。
 */
const groupId = z.string().uuid();
const groupParams = z.strictObject({ groupId });

/** 编号的数组，没有重复；重复的编号算形状不合（人员规格 G-02）。 */
const projectIds = z
  .array(z.string().uuid())
  .refine((ids) => new Set(ids).size === ids.length, "工程编号有重复");

export const getGroupProjectsRoute = route("admin", {
  method: "get",
  path: `${API_PREFIX}/groups/{groupId}/projects`,
  operationId: "getGroupProjects",
  summary: "一个组看得见的工程",
  description: "这个组的成员看得见哪些工程，回工程编号的集合。组不存在回 404。",
  tags: ["projects"],
  request: { params: groupParams },
  responses: {
    200: json(z.strictObject({ projectIds: z.array(z.string().uuid()) }), "这个组看得见的工程编号"),
    ...errors(401, 403, 404, 500),
  },
});

export const setGroupProjectsRoute = route("admin", {
  method: "put",
  path: `${API_PREFIX}/groups/{groupId}/projects`,
  operationId: "setGroupProjects",
  summary: "整体替换一个组看得见的工程",
  description:
    "请求里的集合换掉原来的集合。和原来一样（不看顺序）也回 200，这时什么都没动。组不存在回 404；工程编号不存在回 400。",
  tags: ["projects"],
  request: {
    params: groupParams,
    body: {
      required: true,
      content: { "application/json": { schema: z.strictObject({ projectIds }) } },
    },
  },
  responses: {
    200: json(
      z.strictObject({ projectIds: z.array(z.string().uuid()) }),
      "换好之后这个组看得见的工程编号",
    ),
    ...errors(400, 401, 403, 404, 500),
  },
});

/** 契约文档需要的全部内容；listAdministeredProjects 必须先于 detailRoute 注册（设计 2A §6.1）。 */
export const projectsContract = {
  name: "projects",
  routes: [
    listRoute,
    createRoute,
    listAdministeredProjectsRoute,
    detailRoute,
    updateRoute,
    deleteRoute,
    getProjectAdminsRoute,
    setProjectAdminsRoute,
    getProjectCollaboratorsRoute,
    setProjectCollaboratorsRoute,
    getProjectAccessRoute,
    setProjectAccessRoute,
    getGroupProjectsRoute,
    setGroupProjectsRoute,
  ],
} as const;
