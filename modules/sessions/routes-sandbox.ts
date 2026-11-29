import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import {
  createSandboxRequest,
  discardSandboxRequest,
  projectIdParam,
  sandboxIdParam,
  sandboxSchema,
} from "./schemas.ts";

/**
 * 沙盒的四条路由声明（设计 04「契约」，规格 A-01 的表）。只有形状，没有行为：生成契约文档时
 * 只读声明，不起数据库（铁律 5）。访问级别全部 user；合入没有请求体，废弃的 force 是唯一可选键。
 */

export const createSandboxRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/projects/{projectId}/sandboxes`,
  operationId: "createSandbox",
  summary: "建任务沙盒",
  description:
    "按任务名开一个工作树和它自己的会话。同名的在役沙盒已有时回 200 和已有的那个（目录不在就挂回去）；名字被一个已合入未废弃的沙盒占着时回 409。在役数到配额回 409。",
  tags: ["sessions"],
  request: {
    params: projectIdParam,
    body: { required: true, content: { "application/json": { schema: createSandboxRequest } } },
  },
  responses: {
    201: json(z.strictObject({ sandbox: sandboxSchema }), "建出来了"),
    200: json(z.strictObject({ sandbox: sandboxSchema }), "回已有的"),
    ...errors(400, 401, 404, 409, 500),
  },
});

export const listSandboxesRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/projects/{projectId}/sandboxes`,
  operationId: "listProjectSandboxes",
  summary: "沙盒清单",
  description:
    "这个工程所有没废弃的沙盒，状态按现算回（idle、dirty、ready、conflict、resolved、merged、missing、unknown、discarded 九者之一；ahead、behind 是与默认分支的差，算不出来是空）。quota 是在役沙盒的配额。哪个沙盒的 git 出事只它自己 unknown，别的不受影响。",
  tags: ["sessions"],
  request: { params: projectIdParam },
  responses: {
    200: json(
      z.strictObject({ sandboxes: z.array(sandboxSchema), quota: z.number().int().min(1) }),
      "在役的沙盒加配额",
    ),
    ...errors(401, 404, 500),
  },
});

export const mergeSandboxRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/projects/{projectId}/sandboxes/{sandboxId}/merge`,
  operationId: "mergeSandbox",
  summary: "合入沙盒",
  description:
    "在临时树里做一次不快进的合并，落锤把默认分支拨到合并提交上；撞冲突整体撤回、给沙盒的会话派解冲突的指令，回 409。合入成功即收回：会话结束、工作树和分支都清掉（工作树里还有未提交改动时不摘不删，状态仍是 merged）。已合入、已废弃或没有未合入提交的回 409。",
  tags: ["sessions"],
  request: { params: sandboxIdParam },
  responses: {
    200: json(z.strictObject({ sandbox: sandboxSchema }), "合入了，状态 merged"),
    ...errors(400, 401, 404, 409, 500),
  },
});

export const discardSandboxRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/projects/{projectId}/sandboxes/{sandboxId}/discard`,
  operationId: "discardSandbox",
  summary: "废弃沙盒",
  description:
    "先查有没有未合入的提交或未提交的改动：有的话必须带 force，否则回 409，这时会话进程、工作树、分支都没动（工作树目录已经不在时这条规矩不变）。过了这一关才强杀它的会话进程（5 秒封顶），杀完再数一遍，这时才数出东西而没点强制的同样回 409、不摘树不删分支；否则摘工作树、删分支；名字之后可以再用。已废弃的再废弃一次回 200。",
  tags: ["sessions"],
  request: {
    params: sandboxIdParam,
    body: { required: true, content: { "application/json": { schema: discardSandboxRequest } } },
  },
  responses: {
    200: json(z.strictObject({ ok: z.literal(true) }), "废弃了"),
    ...errors(400, 401, 404, 409, 500),
  },
});
