import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { batchDispatchRequest, batchDispatchResponse } from "./schemas.ts";

/**
 * 多工程批量派单的纯数据路由声明（BD-01、BD-03，设计 D3，2026-12-07）。
 * 只有形状、没有行为：生成 OpenAPI 3.1 文档时不起数据库（铁律 5）。
 * 访问级别为 user（cookieSession），旧广播路径 POST /api/agents/broadcast 不保留（一律回 404）。
 */

export const createBatchDispatchRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/batch-dispatch`,
  operationId: "createBatchDispatch",
  summary: "多工程批量派单",
  description:
    "将同一条任务说明按输入顺序独立派发到 1..20 个目标工程的任务队列（缺省优先级 low，来源固定 batch-dispatch）。逐工程核验可见性并独立事务入队：单工程不可见、不存在、被安检拦截或异常均不中断其余工程；当全部目标工程均被安检拦截时回 422 batch_dispatch_text_blocked，其余情形回 200 并逐项回报结果。",
  tags: ["batch-dispatch"],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: batchDispatchRequest } },
    },
  },
  responses: {
    200: json(batchDispatchResponse, "批量派单逐项结果"),
    ...errors(400, 401, 422, 500),
  },
});

export const batchDispatchContract = {
  name: "batch-dispatch",
  routes: [createBatchDispatchRoute],
} as const;
