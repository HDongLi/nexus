import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  enqueueTaskRequest,
  enqueueTaskResponse,
  projectParams,
  singleTaskSchema,
  taskListSchema,
  taskParams,
} from "./schemas.ts";

/**
 * 这个模块的路由声明（设计 05「契约」的七条路由表，规格 Q-01）。只有形状，没有行为：
 * 生成契约文档时只读声明，不起数据库（铁律 5）。访问级别全部 user：看得见工程的人都能入队和操作（规格裁决 7）。
 * 旧的 /api/projects/{name}/queue 四条路径不保留，打到那儿一律 404（规格 Q-03）：访问闸对没有声明的路由本来就回 404。
 */

const TASKS = `${API_PREFIX}/projects/{projectId}/queue/tasks`;
const TASK = `${TASKS}/{taskId}`;

/** 清单不翻页：没收场的全部在前（排队、在跑、等人），其后最近 50 条已收场的、新的在前（规格 Q-16）。 */
export const listQueueTasksRoute = route("user", {
  method: "get",
  path: TASKS,
  operationId: "listQueueTasks",
  summary: "任务清单",
  description:
    "这个工程的任务，次序就是真实处境：没收场的全部在前（排队的按派发次序，其后在跑的，再其后等人的），其后是最近 50 条已收场的、新的在前。看不见的工程回 404。",
  tags: ["queue"],
  request: { params: projectParams },
  responses: {
    200: json(taskListSchema, "任务，在途的在前"),
    ...errors(401, 404, 500),
  },
});

/**
 * 入队。请求体是严格对象：谁入的、从哪来的、现在什么状态由平台记，多一个键（source、status、createdById）一律 400（规格 Q-02）。
 * 判重命中回 200 和已有的那条；脱敏时带 inspection（编排者 2026-11-29 改判：进成功体，同会话模块发消息那条）。
 */
export const enqueueTaskRoute = route("user", {
  method: "post",
  path: TASKS,
  operationId: "enqueueTask",
  summary: "入队",
  description:
    "把一件活交给代理去做。任务说明过一遍检查件：拦截回 422，脱敏则库里的是脱敏版、响应带命中的类型和次数。同一个工程里没收场的任务中判重键相同的，不新建，回 200 和已有的那条。",
  tags: ["queue"],
  request: {
    params: projectParams,
    body: { required: true, content: { "application/json": { schema: enqueueTaskRequest } } },
  },
  responses: {
    201: json(enqueueTaskResponse, "入队了"),
    200: json(enqueueTaskResponse, "判重命中：回已有的那条"),
    ...errors(400, 401, 404, 422, 500),
  },
});

export const getTaskRoute = route("user", {
  method: "get",
  path: TASK,
  operationId: "getTask",
  summary: "读一条任务",
  description: "看不见的工程、不存在的任务回同一个 404。",
  tags: ["queue"],
  request: { params: taskParams },
  responses: {
    200: json(singleTaskSchema, "任务"),
    ...errors(401, 404, 500),
  },
});

/** 取消：排队中的立刻置已取消；在跑或等人的先让它的沙盒会话停掉，沙盒按规格 Q-35 处置。已收场的回 409。 */
export const cancelTaskRoute = route("user", {
  method: "post",
  path: `${TASK}/cancel`,
  operationId: "cancelTask",
  summary: "取消任务",
  description:
    "排队中的立刻置已取消，不会再派。在跑或等人的先让它的沙盒会话停掉，再置已取消；沙盒里没有东西可看的由队列废弃，有东西的留给人。已收场的回 409 queue_task_closed。没有请求体。",
  tags: ["queue"],
  request: { params: taskParams },
  responses: {
    200: json(singleTaskSchema, "已取消"),
    ...errors(401, 404, 409, 500),
  },
});

export const pinTaskRoute = route("user", {
  method: "post",
  path: `${TASK}/pin`,
  operationId: "pinTask",
  summary: "置顶任务",
  description:
    "只对排队中的：它就是这个工程下一个被派发的。再置顶一次把时刻更新成现在，排到其它置顶任务的前面。不改正文和优先级。对在跑、等人的回 409 queue_not_queued，对已收场的回 409 queue_task_closed。没有请求体。",
  tags: ["queue"],
  request: { params: taskParams },
  responses: {
    200: json(singleTaskSchema, "置顶了"),
    ...errors(401, 404, 409, 500),
  },
});

export const resumeTaskRoute = route("user", {
  method: "post",
  path: `${TASK}/resume`,
  operationId: "resumeTask",
  summary: "继续任务",
  description:
    "只对等人的：把任务说明再发一遍给它的沙盒会话，前面加一句固定的说明，会话没在跑就拉起；任务回到在跑。沙盒已经被废弃的回 409 queue_sandbox_gone（页面上指引用重试），不在等人的回 409 queue_not_waiting。没有请求体。",
  tags: ["queue"],
  request: { params: taskParams },
  responses: {
    200: json(singleTaskSchema, "回到在跑了"),
    ...errors(401, 404, 409, 422, 500),
  },
});

export const retryTaskRoute = route("user", {
  method: "post",
  path: `${TASK}/retry`,
  operationId: "retryTask",
  summary: "重试任务",
  description:
    "只对失败或已取消的：回到排队，尝试次数加一，换一个新沙盒；说明、优先级、判重键、置顶时刻不变。上一次的沙盒不因此被动。对别的状态回 409 queue_not_retryable。没有请求体。",
  tags: ["queue"],
  request: { params: taskParams },
  responses: {
    200: json(singleTaskSchema, "回到排队了"),
    ...errors(401, 404, 409, 500),
  },
});

/** 契约文档需要的全部内容：七条声明，访问级别各自带着。 */
export const queueContract = {
  name: "queue",
  routes: [
    listQueueTasksRoute,
    enqueueTaskRoute,
    getTaskRoute,
    cancelTaskRoute,
    pinTaskRoute,
    resumeTaskRoute,
    retryTaskRoute,
  ],
} as const;
