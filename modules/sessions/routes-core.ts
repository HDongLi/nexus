import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import {
  assistantSchema,
  attachmentSchema,
  createSessionRequest,
  entrySchema,
  inspectionSchema,
  projectIdParam,
  projectStateSchema,
  sendMessageRequest,
  sessionIdParam,
  sessionSchema,
  startSessionRequest,
  streamQuery,
  transcriptQuery,
} from "./schemas.ts";

/**
 * 会话与消息那十三条路由的声明（设计 04「契约」）；助手管理的五条在 routes-assistants.ts（设计 04b）。只有形状，没有行为：生成契约文档时只读声明，
 * 不起数据库（铁律 5）。这条文件只依赖 @nexus/http-kit、zod 和 schemas.ts（纯形状）。
 *
 * 访问级别全部 user（规格 A-01 的表）；回执的两条在 routes-receipts.ts。
 * 旧路径一律不保留：访问闸对没有声明的路由回 404，这里什么都不用写（规格 A-03）。
 */

const NOT_FOUND_DESCRIPTION = "看不见和不存在回得一样，都是 404";

export const listAssistantsRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/assistants`,
  operationId: "listAssistants",
  summary: "助手清单",
  description:
    "库里的助手，各带此刻能不能用：恰好三个键，所有登录的人都看得到（2026-12-02 T-0067 起清单来自库，启动配置只是首启的种子）。代码里不写死任何一家。",
  tags: ["sessions"],
  responses: {
    200: json(z.strictObject({ assistants: z.array(assistantSchema) }), "库里的助手，三个键"),
    ...errors(401, 500),
  },
});

export const overviewRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/overview`,
  operationId: "getOverview",
  summary: "工作台总览",
  description:
    "只回当前登录的人看得见的工程，每个工程一条：主会话、在役沙盒数、冲突记录数、在跑的聊天位数。只读库。",
  tags: ["sessions"],
  responses: {
    200: json(z.strictObject({ projects: z.array(projectStateSchema) }), "看得见的工程的态势"),
    ...errors(401, 500),
  },
});

export const listSessionsRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects/{projectId}/sessions`,
  operationId: "listProjectSessions",
  summary: "一个工程的会话清单",
  description: `主会话置顶，聊天位、沙盒会话跟着；只含没收起的。${NOT_FOUND_DESCRIPTION}。`,
  tags: ["sessions"],
  request: { params: projectIdParam },
  responses: {
    200: json(z.strictObject({ sessions: z.array(sessionSchema) }), "这个工程没收起的会话"),
    ...errors(401, 404, 500),
  },
});

export const createSessionRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/projects/{projectId}/sessions`,
  operationId: "createSession",
  summary: "建会话",
  description:
    "种类 main 或 chat；聊天位要有名字。主会话一个工程恰一：第一次建出它，之后再建回 200 和已有的那个。能选的只有助手编号。",
  tags: ["sessions"],
  request: {
    params: projectIdParam,
    body: { required: true, content: { "application/json": { schema: createSessionRequest } } },
  },
  responses: {
    201: json(z.strictObject({ session: sessionSchema }), "建出来了"),
    200: json(z.strictObject({ session: sessionSchema }), "主会话已经在，回已有的"),
    ...errors(400, 401, 404, 409, 500),
  },
});

export const getSessionRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects/{projectId}/sessions/{sessionId}`,
  operationId: "getSession",
  summary: "一个会话",
  description: `会话记录加它的状态和工作态。只读库，不为它跑 git、不起子进程。${NOT_FOUND_DESCRIPTION}。`,
  tags: ["sessions"],
  request: { params: sessionIdParam },
  responses: {
    200: json(z.strictObject({ session: sessionSchema }), "这个会话"),
    ...errors(401, 404, 500),
  },
});

export const startSessionRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/projects/{projectId}/sessions/{sessionId}/start`,
  operationId: "startSession",
  summary: "启动会话",
  description:
    "启动立刻回：会话的状态是 starting，代理表示就绪后变 running。已经在跑（或在拉起）就回 200，什么都不做。reset 为真就从空的上下文重新开始。已收起的会话回 409 sessions_session_archived。",
  tags: ["sessions"],
  request: {
    params: sessionIdParam,
    body: { required: true, content: { "application/json": { schema: startSessionRequest } } },
  },
  responses: {
    200: json(z.strictObject({ session: sessionSchema }), "启动了，或者在跑"),
    ...errors(400, 401, 404, 409, 500),
  },
});

export const stopSessionRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/projects/{projectId}/sessions/{sessionId}/stop`,
  operationId: "stopSession",
  summary: "停止会话",
  description:
    "请代理退出，最多等 10 秒，还在就强杀；记录和轨迹都留着。本来就没在跑的回 200，什么都不做。",
  tags: ["sessions"],
  request: { params: sessionIdParam },
  responses: {
    200: json(z.strictObject({ session: sessionSchema }), "停了，或者本来就没在跑"),
    ...errors(400, 401, 404, 500),
  },
});

export const interruptSessionRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/projects/{projectId}/sessions/{sessionId}/interrupt`,
  operationId: "interruptSession",
  summary: "打断本轮",
  description:
    "让代理停掉手上这一轮，进程留着：轨迹记一条系统条目，工作态翻假，状态仍是 running。没在处理的回 200，什么都不做。已收起的会话回 409 sessions_session_archived。",
  tags: ["sessions"],
  request: { params: sessionIdParam },
  responses: {
    200: json(z.strictObject({ session: sessionSchema }), "打断了，或者没在处理"),
    ...errors(400, 401, 404, 409, 500),
  },
});

/**
 * 第十八条（2026-12-01 T-0065，规格 A-75 到 A-77）：收起，不删记录。方法用 DELETE 是照规格的路由表——
 * 页面上这个动作叫「删除」；记录、轨迹、附件都留着，只是不再出现在清单里。
 */
export const archiveSessionRoute = route("user", {
  method: "delete",
  path: `${API_PREFIX}/projects/{projectId}/sessions/{sessionId}`,
  operationId: "archiveSession",
  summary: "收起会话",
  description:
    "把一个聊天位从清单里收起：记录、对话轨迹、附件都留着，只是清单和总览里不再有它。在跑的先停（同停止）。已经收起的回 200、什么都不做。主会话回 409 sessions_main_session；沙盒会话跟着沙盒走，回 409 sessions_sandbox_session。",
  tags: ["sessions"],
  request: { params: sessionIdParam },
  responses: {
    200: json(z.strictObject({ session: sessionSchema }), "收起了；archivedAt 不是空串"),
    ...errors(401, 404, 409, 500),
  },
});

export const sendMessageRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/projects/{projectId}/sessions/{sessionId}/messages`,
  operationId: "sendMessage",
  summary: "发消息",
  description:
    "正文 1 到 20000 个码点，可带附件编号。消息先落轨迹（201 带回这条条目），然后才投给代理；会话没在跑的先拉起来，拉起来也不影响「已经记下」。安检命中的类型和次数在 inspection 里。已收起的会话回 409 sessions_session_archived。",
  tags: ["sessions"],
  request: {
    params: sessionIdParam,
    body: { required: true, content: { "application/json": { schema: sendMessageRequest } } },
  },
  responses: {
    201: json(
      z.strictObject({ entry: entrySchema, session: sessionSchema, inspection: inspectionSchema }),
      "记下了",
    ),
    ...errors(400, 401, 404, 409, 422, 500),
  },
});

export const transcriptRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects/{projectId}/sessions/{sessionId}/transcript`,
  operationId: "getTranscript",
  summary: "读轨迹",
  description:
    "给 after 回它之后的（旧的在前）；给 before 回它之前的最新若干条（旧的在前）；都不给回最新的若干条。limit 缺省 100、最大 500。只读库。",
  tags: ["sessions"],
  request: { params: sessionIdParam, query: transcriptQuery },
  responses: {
    200: json(
      z.strictObject({
        entries: z.array(entrySchema),
        lastSeq: z.number().int().min(0),
        hasMore: z.boolean(),
      }),
      "轨迹的一段",
    ),
    ...errors(400, 401, 404, 500),
  },
});

/**
 * 上传附件：multipart 里恰好一个文件。图片 10 MB、其他 20 MB，超了 413；空文件 400。
 * 形状用一份裸 JSON Schema 声明，不用 zod：@hono/zod-openapi 见了 zod 形状会主动挂上 form 校验
 * 中间件，把整个请求体读进内存才判（规格 A-40 要边读边拒）；裸形状不挂中间件，流在处理函数里边读边验。
 * 读契约的人看到的还是 file: binary，生成的文档一个字不差（2026-11-29 实测后定）。
 */
const uploadBody = {
  type: "object" as const,
  properties: { file: { type: "string" as const, format: "binary" } },
  required: ["file"],
  additionalProperties: false,
};

export const uploadAttachmentRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/projects/{projectId}/attachments`,
  operationId: "uploadAttachment",
  summary: "传附件",
  description:
    "multipart 里恰好一个文件。图片 10 MB、其他 20 MB，超了回 413 且盘上没有文件；空文件回 400。回四个键，没有服务器上的路径。",
  tags: ["sessions"],
  request: {
    params: projectIdParam,
    body: { required: true, content: { "multipart/form-data": { schema: uploadBody } } },
  },
  responses: {
    201: json(z.strictObject({ attachment: attachmentSchema }), "传好了"),
    ...errors(400, 401, 404, 413, 500),
  },
});

/** 第十八条是活的条目和状态怎么到页面：每会话一条单向流（SSE，设计 04「契约」）。 */
export const streamSessionRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects/{projectId}/sessions/{sessionId}/stream`,
  operationId: "streamSession",
  summary: "会话的实时流",
  description:
    "text/event-stream：先把 after 之后的条目补一遍，再推新条目（event: entry）和会话状态（event: status），15 秒一行注释当心跳。断开用 EventSource，页面拿生成的客户端给的地址开流，不手写路径。",
  tags: ["sessions"],
  request: { params: sessionIdParam, query: streamQuery },
  responses: {
    200: {
      description: "条目与状态的流",
      content: { "text/event-stream": { schema: z.string() } },
    },
    ...errors(401, 404, 500),
  },
});
