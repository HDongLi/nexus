import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import {
  assistantConfigListSchema,
  assistantConfigSchema,
  assistantIdParam,
  createAssistantRequest,
  probeResultSchema,
  updateAssistantRequest,
} from "./schemas.ts";

/**
 * 助手管理的五条路由的声明（设计 04b「契约」的六条路由表，2026-12-02 T-0067；第六条 GET /assistants 的
 * 三键清单不变，声明在 routes-core.ts）。只有形状，没有行为：生成契约文档时只读声明，不起数据库（铁律 5）。
 * 这条文件只依赖 @nexus/http-kit、zod 和 schemas.ts（纯形状）。
 *
 * 三键清单是 user；其余五条 admin：非管理员被访问闸拦在处理函数之前（403 auth_forbidden），处理函数里不再判一次。
 * 路径里的 assistantId 是短名，不是 UUID（表的主键就是短名）。
 */

const COLLECTION = `${API_PREFIX}/assistants`;
const MEMBER = `${COLLECTION}/{assistantId}`;

export const listAssistantConfigsRoute = route("admin", {
  method: "get",
  path: `${COLLECTION}/config`,
  operationId: "listAssistantConfigs",
  summary: "助手的配置清单",
  description:
    "管理员专用：每条带完整的配置（十三键），按创建时间升序。available 是此刻能不能用（可执行文件在不在 PATH 上，60 秒缓存，不起子进程）。",
  tags: ["sessions"],
  responses: {
    200: json(assistantConfigListSchema, "全部助手的配置"),
    ...errors(401, 403, 500),
  },
});

export const createAssistantRoute = route("admin", {
  method: "post",
  path: COLLECTION,
  operationId: "createAssistant",
  summary: "登记助手",
  description:
    "编号可省，省了平台铸一个（a- 加十二位十六进制）。表里一条默认都没有时，第一条新建的自动是默认。请求体是严格对象，多一个键 400；固定值的环境变量里出现凭据样式的值 400（改用按名字透传）；这个适配器用不上的键带了 400。编号被占用 409 sessions_assistant_taken。",
  tags: ["sessions"],
  request: {
    body: { required: true, content: { "application/json": { schema: createAssistantRequest } } },
  },
  responses: {
    201: json(z.strictObject({ assistant: assistantConfigSchema }), "登记成功"),
    ...errors(400, 401, 403, 409, 500),
  },
});

export const updateAssistantRoute = route("admin", {
  method: "patch",
  path: MEMBER,
  operationId: "updateAssistant",
  summary: "改助手",
  description:
    "只改请求里带了的键，至少带一个；带到的键整体替换（command、env、envNames 可以用空数组和空对象清掉），没带的保持原值。和原来一样也回 200，这时不写、不发事件。设某一条为默认是一条事务里先清后立。编号不可改。",
  tags: ["sessions"],
  request: {
    params: assistantIdParam,
    body: { required: true, content: { "application/json": { schema: updateAssistantRequest } } },
  },
  responses: {
    200: json(z.strictObject({ assistant: assistantConfigSchema }), "改好了，或者什么都没变"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const deleteAssistantRoute = route("admin", {
  method: "delete",
  path: MEMBER,
  operationId: "deleteAssistant",
  summary: "移除助手",
  description:
    "还有没收起的会话在用它时回 409 sessions_assistant_in_use，不动。移除后新会话不能再选它；已有的对话记录都还在。",
  tags: ["sessions"],
  request: { params: assistantIdParam },
  responses: {
    200: json(z.strictObject({ ok: z.literal(true) }), "移除了"),
    ...errors(401, 403, 404, 409, 500),
  },
});

export const probeAssistantRoute = route("admin", {
  method: "post",
  path: `${MEMBER}/probe`,
  operationId: "probeAssistant",
  summary: "试一下",
  description:
    "照和生产一样的路拉起这个助手：拼环境、握手、发一句、等本轮结束，工具全关、不铸凭据。通了带用了多少毫秒和回话；不通带一句人话（不走错误码）。单次上界 30 秒，到点收进程。没有请求体，什么都不改、不发事件。",
  tags: ["sessions"],
  request: { params: assistantIdParam },
  responses: {
    200: json(probeResultSchema, "通了带 latencyMs 与 reply，不通带 reason"),
    ...errors(401, 403, 404, 500),
  },
});
