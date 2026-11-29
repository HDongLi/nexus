import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  createServerRequest,
  groupParams,
  okSchema,
  serverIdsSchema,
  serverListSchema,
  serverParams,
  setServerSettingsRequest,
  singleServerSchema,
  singleSettingsSchema,
  updateServerRequest,
  verifyResultSchema,
} from "./schemas.ts";

/**
 * 这个模块的路由声明（设计 06a「契约」的十条路由表，规格 RL-01）。只有形状，没有行为：
 * 生成契约文档时只读声明，不起数据库（铁律 5）。
 *
 * 两条 user（清单、按编号读）：看不见的由用例回 404。其余八条 admin：非管理员被访问闸拦在处理函数之前
 * （403 auth_forbidden），处理函数里不再判一次。旧的 /api/platform/* 路径不保留，打到那儿一律 404（规格 RL-03）：
 * 访问闸对没有声明的路由本来就回 404。
 */

const COLLECTION = `${API_PREFIX}/servers`;
const MEMBER = `${COLLECTION}/{serverId}`;
const GROUP_SERVERS = `${API_PREFIX}/groups/{groupId}/servers`;

export const listRoute = route("user", {
  method: "get",
  path: COLLECTION,
  operationId: "listServers",
  summary: "服务器清单",
  description:
    "只回当前登录的人看得见的服务器，按名字升序。没被任何用户组认领的人人看得见；被认领的只有那个组的成员和管理员看得见。清单里没有连接档案和应用根目录，也不探远端：验活是库里的旧数。",
  tags: ["servers"],
  responses: {
    200: json(serverListSchema, "看得见的服务器，按名字升序"),
    ...errors(401, 500),
  },
});

export const createRoute = route("admin", {
  method: "post",
  path: COLLECTION,
  operationId: "createServer",
  summary: "登记服务器",
  description:
    "落一条记录：名字、入口地址、头像字、备注。登记不连那台机器。名字全平台唯一，比较时不分大小写。连接档案和应用根目录另走设置那一条。",
  tags: ["servers"],
  request: {
    body: { required: true, content: { "application/json": { schema: createServerRequest } } },
  },
  responses: {
    201: json(singleServerSchema, "登记成功"),
    ...errors(400, 401, 403, 409, 500),
  },
});

export const getRoute = route("user", {
  method: "get",
  path: MEMBER,
  operationId: "getServer",
  summary: "读一台服务器",
  description: "看不见和不存在回得一样，都是 404。回应里没有连接档案和应用根目录。",
  tags: ["servers"],
  request: { params: serverParams },
  responses: {
    200: json(singleServerSchema, "这台服务器"),
    ...errors(401, 404, 500),
  },
});

export const updateRoute = route("admin", {
  method: "patch",
  path: MEMBER,
  operationId: "updateServer",
  summary: "改名字、入口地址、头像字、备注",
  description:
    "只改请求里带了的键，至少带一个。和原来一样也回 200，这时什么都没动。按编号改，绑定、认领、历史都还指得上。",
  tags: ["servers"],
  request: {
    params: serverParams,
    body: { required: true, content: { "application/json": { schema: updateServerRequest } } },
  },
  responses: {
    200: json(singleServerSchema, "改好了"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const deleteRoute = route("admin", {
  method: "delete",
  path: MEMBER,
  operationId: "deleteServer",
  summary: "移除服务器",
  description:
    "连接设置和用户组的认领关系一并删掉。这台服务器上还有工程绑着时回 409 servers_has_bindings，不动。",
  tags: ["servers"],
  request: { params: serverParams },
  responses: {
    200: json(okSchema, "移除了"),
    ...errors(401, 403, 404, 409, 500),
  },
});

export const getSettingsRoute = route("admin", {
  method: "get",
  path: `${MEMBER}/settings`,
  operationId: "getServerSettings",
  summary: "读连接设置",
  description:
    "连接档案和应用根目录，只有管理员看得到。都没配时连接档案是 null、应用根目录是空串。",
  tags: ["servers"],
  request: { params: serverParams },
  responses: {
    200: json(singleSettingsSchema, "这台的连接设置"),
    ...errors(401, 403, 404, 500),
  },
});

export const setSettingsRoute = route("admin", {
  method: "put",
  path: `${MEMBER}/settings`,
  operationId: "setServerSettings",
  summary: "整体替换连接设置",
  description:
    "连接档案和应用根目录都必须带，整体替换：清掉档案给 null，清掉应用根目录给空串。连接档案恰好是用户、主机、端口三样，带别的键（口令、钥匙）一律 400。和原来一样也回 200，这时什么都没动。",
  tags: ["servers"],
  request: {
    params: serverParams,
    body: {
      required: true,
      content: { "application/json": { schema: setServerSettingsRequest } },
    },
  },
  responses: {
    200: json(singleSettingsSchema, "换好之后这台的连接设置"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const verifyRoute = route("admin", {
  method: "post",
  path: `${MEMBER}/verify`,
  operationId: "verifyServer",
  summary: "验证连接",
  description:
    "用这台的连接档案和平台的部署钥匙，在服务器上跑一条什么都不改的命令，10 秒内回结果。通了带用了多少毫秒；不通带一句原因。平台没配部署钥匙、或这台没配连接档案回 409 servers_unconfigured。没有请求体。",
  tags: ["servers"],
  request: { params: serverParams },
  responses: {
    200: json(verifyResultSchema, "通了带 latencyMs，不通带 reason"),
    ...errors(401, 403, 404, 409, 500),
  },
});

/**
 * 一个用户组看得见哪些服务器那两条（规格 RL-16）：关系表是这个模块的，路由也归它，路径跟着用户组走
 * （设计 06a「契约」；同工程模块的 /groups/{groupId}/projects）。都是 admin：改的是「谁看得见」。
 */
export const getGroupServersRoute = route("admin", {
  method: "get",
  path: GROUP_SERVERS,
  operationId: "getGroupServers",
  summary: "一个组看得见的服务器",
  description: "这个组的成员看得见哪些服务器，回服务器编号的集合。组不存在回 404。",
  tags: ["servers"],
  request: { params: groupParams },
  responses: {
    200: json(serverIdsSchema, "这个组看得见的服务器编号"),
    ...errors(401, 403, 404, 500),
  },
});

export const setGroupServersRoute = route("admin", {
  method: "put",
  path: GROUP_SERVERS,
  operationId: "setGroupServers",
  summary: "整体替换一个组看得见的服务器",
  description:
    "请求里的集合换掉原来的集合。和原来一样（不看顺序）也回 200，这时什么都没动。组不存在回 404；服务器编号不存在回 400，整份不生效。",
  tags: ["servers"],
  request: {
    params: groupParams,
    body: {
      required: true,
      content: { "application/json": { schema: serverIdsSchema } },
    },
  },
  responses: {
    200: json(serverIdsSchema, "换好之后这个组看得见的服务器编号"),
    ...errors(400, 401, 403, 404, 500),
  },
});

/** 契约文档需要的全部内容：十条声明，访问级别各自带着。 */
export const serversContract = {
  name: "servers",
  routes: [
    listRoute,
    createRoute,
    getRoute,
    updateRoute,
    deleteRoute,
    getSettingsRoute,
    setSettingsRoute,
    verifyRoute,
    getGroupServersRoute,
    setGroupServersRoute,
  ],
} as const;
