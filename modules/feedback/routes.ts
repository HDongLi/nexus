import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  acceptFeedbackRequest,
  acceptFeedbackResponseSchema,
  addFeedbackNoteRequest,
  createFeedbackRequest,
  feedbackCountsSchema,
  feedbackIdParam,
  listFeedbackQuery,
  listFeedbackResponseSchema,
  likeResultSchema,
  myFeedbackSchema,
  publicItemSchema,
  questionFeedbackRequest,
  rejectFeedbackRequest,
  replyRequest,
  setLikeRequest,
  singleItemSchema,
} from "./schemas.ts";

/**
 * 这个模块的路由声明（设计 11「契约」的十条路由表，规格 FB-01）。只有形状，没有行为：
 * 生成契约文档时只读声明，不起数据库（铁律 5）。前四条是用户那一侧（user），后六条是分拣这一侧（admin）：
 * 分拣只有管理员（题 5），非管理员被访问闸拦在处理函数之前，回 403。
 * 旧的七条路径（/api/feedback/list 等）不在 /api/v1/ 下，模块不写代码：访问闸对没有声明的路由本来就回 404（规格 FB-03、FB-08）。
 * 十条里没有 delete：意见和时间线不删（规格 FB-34）。
 */

const BASE = `${API_PREFIX}/feedback`;
const ITEM = `${BASE}/{feedbackId}`;

export const createFeedbackRoute = route("user", {
  method: "post",
  path: BASE,
  operationId: "createFeedback",
  summary: "提交意见",
  description:
    "对一个自己看得见的工程提一条意见。正文去掉首尾空白后 1 到 2000 个码点。看不见的工程回 404（和不存在的工程分不出）。同一账号 60 秒内的第二条提交或留言回 429 feedback_rate_limited。",
  tags: ["feedback"],
  request: {
    body: { required: true, content: { "application/json": { schema: createFeedbackRequest } } },
  },
  responses: {
    201: json(publicItemSchema, "意见，状态待分拣，时间线是空的"),
    ...errors(400, 401, 403, 404, 429, 500),
  },
});

export const listMyFeedbackRoute = route("user", {
  method: "get",
  path: `${BASE}/mine`,
  operationId: "listMyFeedback",
  summary: "我的意见",
  description: "调用者自己提交的意见，新的在前。时间线里没有内部备注。",
  tags: ["feedback"],
  responses: {
    200: json(myFeedbackSchema, "只有自己的"),
    ...errors(401, 500),
  },
});

export const setFeedbackLikeRoute = route("user", {
  method: "put",
  path: `${ITEM}/like`,
  operationId: "setFeedbackLike",
  summary: "点赞或取消",
  description:
    "按请求里的值落下去：liked 是真就记一笔（赞过了不变），是假就抹掉（没赞过不变）。重放结果不变。意见不存在，或调用者看不见它指着的工程，回同一个 404。",
  tags: ["feedback"],
  request: {
    params: feedbackIdParam,
    body: { required: true, content: { "application/json": { schema: setLikeRequest } } },
  },
  responses: {
    200: json(likeResultSchema, "改完的赞数和请求里的值"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const replyToFeedbackRoute = route("user", {
  method: "post",
  path: `${ITEM}/replies`,
  operationId: "replyToFeedback",
  summary: "追加留言",
  description:
    "只有提交人能加。追问中、完结、已驳回的意见回到待分拣（重开）；已进队列的回 409 feedback_item_queued。不是提交人回 404，和编号不存在分不出。",
  tags: ["feedback"],
  request: {
    params: feedbackIdParam,
    body: { required: true, content: { "application/json": { schema: replyRequest } } },
  },
  responses: {
    201: json(publicItemSchema, "整条意见，时间线里没有内部备注"),
    ...errors(400, 401, 403, 404, 409, 429, 500),
  },
});

export const listFeedbackRoute = route("admin", {
  method: "get",
  path: BASE,
  operationId: "listFeedback",
  summary: "意见池",
  description:
    "全部意见，新的在前，可以按工程、状态、类型筛选。每条的时间线全有，含内部备注。counts 数的是全池，不随筛选变。只读库，不去问队列。",
  tags: ["feedback"],
  request: { query: listFeedbackQuery },
  responses: {
    200: json(listFeedbackResponseSchema, "意见和全池的计数"),
    ...errors(400, 401, 403, 500),
  },
});

export const getFeedbackCountsRoute = route("admin", {
  method: "get",
  path: `${BASE}/counts`,
  operationId: "getFeedbackCounts",
  summary: "计数",
  description: "待分拣几条、追问中几条（在等提交人回话的）。",
  tags: ["feedback"],
  responses: {
    200: json(feedbackCountsSchema, "两个数"),
    ...errors(401, 403, 500),
  },
});

export const acceptFeedbackRoute = route("admin", {
  method: "post",
  path: `${ITEM}/accept`,
  operationId: "acceptFeedback",
  summary: "接受进队列",
  description:
    "对一条待分拣的意见：在这个工程的队列里入一条任务（来源 feedback），再把意见置已进队列。请求体可省；带了 text 就用它当任务文本（1 到 2000 个码点），空或没给用意见的正文。任务文本被检查件拦下回 422 feedback_text_blocked，意见不变、任务数不变；脱敏时响应带 inspection。不是待分拣回 409 feedback_not_pending；工程已删除回 404。",
  tags: ["feedback"],
  request: {
    params: feedbackIdParam,
    body: { required: false, content: { "application/json": { schema: acceptFeedbackRequest } } },
  },
  responses: {
    200: json(acceptFeedbackResponseSchema, "意见（写完看一眼之后的）和任务编号"),
    ...errors(400, 401, 403, 404, 409, 422, 500),
  },
});

export const rejectFeedbackRoute = route("admin", {
  method: "post",
  path: `${ITEM}/reject`,
  operationId: "rejectFeedback",
  summary: "驳回",
  description:
    "对一条待分拣的意见，理由必给（提交人看得见，不能静默拒绝）。置已驳回。不是待分拣回 409 feedback_not_pending。",
  tags: ["feedback"],
  request: {
    params: feedbackIdParam,
    body: { required: true, content: { "application/json": { schema: rejectFeedbackRequest } } },
  },
  responses: {
    200: json(singleItemSchema, "已驳回的意见"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const questionFeedbackRoute = route("admin", {
  method: "post",
  path: `${ITEM}/question`,
  operationId: "questionFeedback",
  summary: "追问",
  description:
    "对一条待分拣的意见，问题必给。置追问中：要等提交人回了话、意见回到待分拣才能再分拣。不是待分拣回 409 feedback_not_pending。",
  tags: ["feedback"],
  request: {
    params: feedbackIdParam,
    body: { required: true, content: { "application/json": { schema: questionFeedbackRequest } } },
  },
  responses: {
    200: json(singleItemSchema, "追问中的意见"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const addFeedbackNoteRoute = route("admin", {
  method: "post",
  path: `${ITEM}/note`,
  operationId: "addFeedbackNote",
  summary: "内部备注",
  description: "对任意状态的意见记一条只有分拣面看得见的备注：不改状态、不改更新时间。",
  tags: ["feedback"],
  request: {
    params: feedbackIdParam,
    body: { required: true, content: { "application/json": { schema: addFeedbackNoteRequest } } },
  },
  responses: {
    200: json(singleItemSchema, "意见，时间线里多了那条内部备注"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

/** 契约文档需要的全部内容：十条声明，访问级别各自带着。 */
export const feedbackContract = {
  name: "feedback",
  routes: [
    createFeedbackRoute,
    listMyFeedbackRoute,
    setFeedbackLikeRoute,
    replyToFeedbackRoute,
    listFeedbackRoute,
    getFeedbackCountsRoute,
    acceptFeedbackRoute,
    rejectFeedbackRoute,
    questionFeedbackRoute,
    addFeedbackNoteRoute,
  ],
} as const;
