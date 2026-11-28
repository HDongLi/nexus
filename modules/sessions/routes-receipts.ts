import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import { createReceiptRequest, receiptSchema, receiptsQuery } from "./schemas.ts";

/**
 * 回执的两条路由加总览助手的归属（设计 04「契约」）。交回执是 public：验证不靠访问闸，
 * 处理函数自己验 Bearer 会话凭据（A-60）。读回执是 user：只回看得见的工程的（A-63）。
 */

export const createReceiptRoute = route("public", {
  method: "post",
  path: `${API_PREFIX}/receipts`,
  operationId: "createReceipt",
  summary: "交完工回执",
  description:
    "代理进程带 Authorization: Bearer <会话凭据> 交回执。凭据没带、不对、已作废回 401。回执属于凭据所在的会话：工程、沙盒由会话推出来，请求体里自报的直接 400。出方向过一遍安检，判了拦截回 422 且不落。",
  tags: ["sessions"],
  request: {
    body: { required: true, content: { "application/json": { schema: createReceiptRequest } } },
  },
  responses: {
    201: json(z.strictObject({ receipt: receiptSchema }), "记下了"),
    ...errors(400, 401, 422, 500),
  },
});

export const listReceiptsRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/receipts`,
  operationId: "listReceipts",
  summary: "读回执",
  description:
    "只回看得见的工程的，管理员全量。after 游标升序，每次至多 200 条；nextAfter 是这批最后一条的序号，hasMore 说明后面还有没有。可按 audience、projectId 过滤。",
  tags: ["sessions"],
  request: { query: receiptsQuery },
  responses: {
    200: json(
      z.strictObject({
        receipts: z.array(receiptSchema),
        nextAfter: z.number().int().min(0),
        hasMore: z.boolean(),
      }),
      "回执的一页",
    ),
    ...errors(400, 401, 500),
  },
});
