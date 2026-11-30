import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  bindingListSchema,
  bindingParams,
  createBindingRequest,
  listBindingsQuery,
  listReleasesQuery,
  okSchema,
  preflightQuery,
  releaseListSchema,
  releaseLogPageSchema,
  releaseLogQuery,
  releaseParams,
  singleBindingSchema,
  singlePreflightSchema,
  singleReleaseDetailSchema,
  singleReleaseSchema,
  updateBindingRequest,
} from "./schemas.ts";

/**
 * 这个模块的路由声明（设计 06b「契约」的十二条路由表，规格 RL-01 的后十二条，2026-11-30）。只有形状，没有行为：
 * 生成契约文档时只读声明，不起数据库（铁律 5）。
 *
 * 三条 user 的读（绑定清单、发布记录清单、读一条、读日志）和三条发起（预检、发布、回退）看不见回 404；
 * 五条 admin（建、改开关、停用、恢复、移除）非管理员被访问闸拦在处理函数之前（403），处理函数里不再判（规格 RL-34）。
 * 归这一波的旧路径（/api/platform/app-deploy 等，规格 RL-03）不保留：访问闸对没有声明的路由本来就回 404。
 */

const COLLECTION = `${API_PREFIX}/bindings`;
const MEMBER = `${COLLECTION}/{bindingId}`;
const RELEASES = `${API_PREFIX}/releases`;

export const listBindingsRoute = route("user", {
  method: "get",
  path: COLLECTION,
  operationId: "listBindings",
  summary: "绑定清单",
  description:
    "只回当前登录的人看得见工程、也看得见服务器的绑定。每条带健康和待发布，都是库里探测算好的数：不探远端、不跑 git。可以按工程、服务器过滤。",
  tags: ["deploy"],
  request: { query: listBindingsQuery },
  responses: {
    200: json(bindingListSchema, "看得见的绑定"),
    ...errors(400, 401, 500),
  },
});

export const createBindingRoute = route("admin", {
  method: "post",
  path: COLLECTION,
  operationId: "createBinding",
  summary: "把工程绑到服务器",
  description:
    "落一条记录：启用、自动发布关、没发成过。这个工程已经绑在这台上了回 200 和已有的那条，不新建。工程或服务器不存在回 400。不连服务器。",
  tags: ["deploy"],
  request: {
    body: { required: true, content: { "application/json": { schema: createBindingRequest } } },
  },
  responses: {
    201: json(singleBindingSchema, "绑好了"),
    200: json(singleBindingSchema, "已经绑过了：已有的那条"),
    ...errors(400, 401, 403, 500),
  },
});

export const updateBindingRoute = route("admin", {
  method: "patch",
  path: MEMBER,
  operationId: "updateBinding",
  summary: "改自动发布开关",
  description:
    "开了之后，默认分支一前移就自动发起发布（预检照过）。值变了发事件；和原来一样也回 200，这时什么都没动。发布期间照常可改。",
  tags: ["deploy"],
  request: {
    params: bindingParams,
    body: { required: true, content: { "application/json": { schema: updateBindingRequest } } },
  },
  responses: {
    200: json(singleBindingSchema, "改好了"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const disableBindingRoute = route("admin", {
  method: "post",
  path: `${MEMBER}/disable`,
  operationId: "disableBinding",
  summary: "停用绑定",
  description:
    "只翻一个标志，不碰服务器上的任何进程：之后对它发布回 409，自动发布跳过它，健康停在 disabled。在途的发布不受影响。没有请求体。",
  tags: ["deploy"],
  request: { params: bindingParams },
  responses: {
    200: json(singleBindingSchema, "停用后的这一条"),
    ...errors(401, 403, 404, 500),
  },
});

export const enableBindingRoute = route("admin", {
  method: "post",
  path: `${MEMBER}/enable`,
  operationId: "enableBinding",
  summary: "恢复绑定",
  description: "把标志翻回来。健康要等下一轮探测才有值。没有请求体。",
  tags: ["deploy"],
  request: { params: bindingParams },
  responses: {
    200: json(singleBindingSchema, "恢复后的这一条"),
    ...errors(401, 403, 404, 500),
  },
});

export const deleteBindingRoute = route("admin", {
  method: "delete",
  path: MEMBER,
  operationId: "deleteBinding",
  summary: "移除绑定",
  description:
    "只是不再往这台发：线上正在跑的那个工程不动，发布历史留着（历史行的 bindingId 变成空串）。这条绑定上有在途的发布时回 409 deploy_release_in_flight。",
  tags: ["deploy"],
  request: { params: bindingParams },
  responses: {
    200: json(okSchema, "移除了"),
    ...errors(401, 403, 404, 409, 500),
  },
});

export const preflightRoute = route("user", {
  method: "get",
  path: `${MEMBER}/releases/preflight`,
  summary: "发布预检",
  operationId: "preflightRelease",
  description:
    "能不能发、不能发的原因（七种码）、要发的提交、这台上发成的提交、迁移的预告（平台用 git 算的，算不出是 null）。不改任何东西；远端只跑一条什么都不改的命令看连不连得上，至多 10 秒。mode=rollback 是一键回退的预检：要发的提交是上一次发成的那个。",
  tags: ["deploy"],
  request: { params: bindingParams, query: preflightQuery },
  responses: {
    200: json(singlePreflightSchema, "预检结果"),
    ...errors(400, 401, 404, 500),
  },
});

export const startReleaseRoute = route("user", {
  method: "post",
  path: `${MEMBER}/releases`,
  operationId: "startRelease",
  summary: "发起发布",
  description:
    "先过一遍预检，有原因回对应的码（409 或 422）、什么都不落；过了落一条在跑的发布记录、立刻开始七步。发的是此刻默认分支的最新提交。没有请求体。",
  tags: ["deploy"],
  request: { params: bindingParams },
  responses: {
    202: json(singleReleaseSchema, "发起了，状态在跑"),
    ...errors(401, 404, 409, 422, 500),
  },
});

export const rollbackRoute = route("user", {
  method: "post",
  path: `${MEMBER}/rollback`,
  operationId: "rollbackBinding",
  summary: "一键回退",
  description:
    "发起一次发布，要发的提交是这台上上一次发成的那个，按那个提交的部署声明跑。成功后顺手关掉这条绑定的自动发布。没有上一次回 409 deploy_nothing_to_rollback。已经执行了的迁移不倒退。没有请求体。",
  tags: ["deploy"],
  request: { params: bindingParams },
  responses: {
    202: json(singleReleaseSchema, "发起了，触发是回退"),
    ...errors(401, 404, 409, 422, 500),
  },
});

export const listReleasesRoute = route("user", {
  method: "get",
  path: RELEASES,
  operationId: "listReleases",
  summary: "发布记录清单",
  description:
    "按发起时间新的在前，每次至多 50 条，末尾那条的编号是游标（nextCursor 为空串说明没有更多）。可以按工程、服务器、状态过滤。只回看得见工程和服务器的。",
  tags: ["deploy"],
  request: { query: listReleasesQuery },
  responses: {
    200: json(releaseListSchema, "一页发布记录"),
    ...errors(400, 401, 500),
  },
});

export const getReleaseRoute = route("user", {
  method: "get",
  path: `${RELEASES}/{releaseId}`,
  operationId: "getRelease",
  summary: "读一条发布记录",
  description: "发布记录加七步各自的结局、时刻、一句原因。看不见和不存在回得一样，都是 404。",
  tags: ["deploy"],
  request: { params: releaseParams },
  responses: {
    200: json(singleReleaseDetailSchema, "这条发布记录"),
    ...errors(401, 404, 500),
  },
});

export const releaseLogRoute = route("user", {
  method: "get",
  path: `${RELEASES}/{releaseId}/log`,
  operationId: "readReleaseLog",
  summary: "读发布日志",
  description:
    "平台写的日志行（序号、时刻、一句话），从 after 之后接着读，每次至多 200 行；nextAfter、hasMore 说明还有没有。没有命令的原始输出，也没有服务器上的路径。",
  tags: ["deploy"],
  request: { params: releaseParams, query: releaseLogQuery },
  responses: {
    200: json(releaseLogPageSchema, "一页日志"),
    ...errors(400, 401, 404, 500),
  },
});

/** 契约文档需要的全部内容：十二条声明，访问级别各自带着。 */
export const deployContract = {
  name: "deploy",
  routes: [
    listBindingsRoute,
    createBindingRoute,
    updateBindingRoute,
    disableBindingRoute,
    enableBindingRoute,
    deleteBindingRoute,
    preflightRoute,
    startReleaseRoute,
    rollbackRoute,
    listReleasesRoute,
    getReleaseRoute,
    releaseLogRoute,
  ],
} as const;
