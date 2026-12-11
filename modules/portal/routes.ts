import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  portalAppsResponseSchema,
  prodAdminAppsResponseSchema,
  projectIdParamSchema,
  resetEntryResponseSchema,
  upsertAppEntryInputSchema,
  upsertEntryResponseSchema,
} from "./schemas.ts";

/**
 * 门户模块的路由声明（规格 AP-01；设计 P2「契约」，2026-12-06 W2-P2-BE；2026-12-10 T-0115 降级管理路由为 user + 用例层强门禁）。
 * 纯数据声明，生成契约时不起数据库（铁律 5）。
 *
 * 四条路由均在 /api/v1/portal 下，路由层访问级别均为 user：三条管理路由在用例层按系统管理员或工程管理员过滤与拦截。
 * 旧路径（/api/my/apps、/api/platform/prod-apps 等，AP-03）不保留，由访问闸直接回 404。
 */

const BASE = `${API_PREFIX}/portal`;
const ADMIN_APPS = `${BASE}/admin/apps`;
const ADMIN_APP = `${ADMIN_APPS}/{projectId}`;

export const listPortalAppsRoute = route("user", {
  method: "get",
  path: `${BASE}/apps`,
  operationId: "listPortalApps",
  summary: "应用大厅清单",
  description:
    "返回当前用户可见、存在权威生效绑定且处于上架状态的应用清单，按 sortOrder 升序、再按 slug 升序。纯读库，不跑 git 或远端探测。",
  tags: ["portal"],
  responses: {
    200: json(portalAppsResponseSchema, "可用应用清单"),
    ...errors(401, 500),
  },
});

export const listProdAdminAppsRoute = route("user", {
  method: "get",
  path: ADMIN_APPS,
  operationId: "listProdAdminApps",
  summary: "生产管理台应用聚合",
  description:
    "系统管理员返回全部工程，工程管理员仅返回所辖工程，无管辖工程普通用户回 403；附权威绑定快照、访问组数、直接访问用户数与零覆盖告警。纯读库。",
  tags: ["portal"],
  responses: {
    200: json(prodAdminAppsResponseSchema, "生产应用聚合"),
    ...errors(401, 403, 500),
  },
});

export const upsertPortalAppEntryRoute = route("user", {
  method: "put",
  path: ADMIN_APP,
  operationId: "upsertPortalAppEntry",
  summary: "配置工程应用入口元数据",
  description:
    "仅系统管理员或本工程管理员可创建或更新指定工程的门户展示与访问入口配置（含可选业务域分组 category，省略时新建默认空串、更新保留既有分组）。校验子路径保留前缀与冲突（409）、外部链接禁公网明文 http（400）、业务域分组与允许图标白名单；原值重发不写库不发事件。",
  tags: ["portal"],
  request: {
    params: projectIdParamSchema,
    body: {
      required: true,
      content: { "application/json": { schema: upsertAppEntryInputSchema } },
    },
  },
  responses: {
    200: json(upsertEntryResponseSchema, "生效后的入口配置与解析地址"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const resetPortalAppEntryRoute = route("user", {
  method: "delete",
  path: ADMIN_APP,
  operationId: "resetPortalAppEntry",
  summary: "恢复工程默认应用入口配置",
  description:
    "仅系统管理员或本工程管理员可删除工程自定义入口行，恢复为默认子路径 /<slug>/、空业务域分组与上架状态。幂等：原本为默认时不写库、不发事件。",
  tags: ["portal"],
  request: {
    params: projectIdParamSchema,
  },
  responses: {
    200: json(resetEntryResponseSchema, "已恢复默认"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const portalContract = {
  name: "portal",
  routes: [
    listPortalAppsRoute,
    listProdAdminAppsRoute,
    upsertPortalAppEntryRoute,
    resetPortalAppEntryRoute,
  ],
} as const;
