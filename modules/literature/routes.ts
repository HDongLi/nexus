import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  getLiteratureFacetsQuery,
  getLiteratureFacetsResponse,
  updateLiteratureCaseTaxonomyRequest,
} from "./schemas-taxonomy.ts";
import {
  caseIdParam,
  createLiteratureTokenRequest,
  getLiteratureCaseResponse,
  getLiteratureCaseWhyResponse,
  issuedLiteratureTokenResponse,
  listLiteratureCasesQuery,
  listLiteratureCasesResponse,
  listLiteratureTokensQuery,
  listLiteratureTokensResponse,
  okResponse,
  singleLiteratureTokenResponse,
  tagLiteratureCaseFeedbackRequest,
  tagLiteratureCaseFeedbackResponse,
  tokenIdParam,
  updateLiteratureCaseTaxonomyResponse,
  updateLiteratureTokenRequest,
} from "./schemas.ts";

/**
 * 纯粹文献馆分面聚合、案卷检索、因果溯源、现实反馈打标、分类校准与 5 条 admin 令牌管理路由声明
 * （2026-12-10 T-0120，2026-12-11 T-0125 扩展 /facets 与 /cases/{caseId}/taxonomy，铁律 1 & 5）。
 */

const BASE = `${API_PREFIX}/literature`;
const FACETS = `${BASE}/facets`;
const CASES = `${BASE}/cases`;
const CASE_ITEM = `${CASES}/{caseId}`;
const TOKENS = `${BASE}/tokens`;
const TOKEN_ITEM = `${TOKENS}/{tokenId}`;
const TAG = ["literature"];

export const getLiteratureFacetsRoute = route("user", {
  method: "get",
  path: FACETS,
  operationId: "getLiteratureFacets",
  summary: "查询文献案卷多维分面实时聚合计数与 5×5 实证意图相变矩阵",
  description:
    "按调用者可见工程范围实时统计总案卷数、多业务职能域共归属计数（固定价值链预设排前）、五大变更意图题材、现实反馈标签、企业本体十类锚点对象的去重案卷数及 5×5 实证意图相变矩阵。",
  tags: TAG,
  request: { query: getLiteratureFacetsQuery },
  responses: {
    200: json(getLiteratureFacetsResponse, "文献案卷三层分类、十类本体对象与 5×5 相变矩阵分面计数"),
    ...errors(400, 401, 404, 500),
  },
});

export const listLiteratureCasesRoute = route("user", {
  method: "get",
  path: CASES,
  operationId: "listLiteratureCases",
  summary: "多维检索文献案卷清单（支持多业务域共归属与 nx:// 本体 URI 穿透）",
  description:
    "按关键词、工程、来源、严重度、主/多业务域、意图题材、规范 nx://<type>/<id> 对象 URI、现实反馈标签与时间范围检索不可篡改文献案卷；严格按系统管理员与工程可编辑范围过滤。",
  tags: TAG,
  request: { query: listLiteratureCasesQuery },
  responses: {
    200: json(listLiteratureCasesResponse, "文献案卷分页列表"),
    ...errors(400, 401, 404, 500),
  },
});

export const getLiteratureCaseRoute = route("user", {
  method: "get",
  path: CASE_ITEM,
  operationId: "getLiteratureCase",
  summary: "查询单宗文献案卷详情与不可篡改时间线",
  description:
    "返回案卷摘要、按因果顺序排列的全部时间线条目及人工现实反馈打标历史；无可见权回 404。",
  tags: TAG,
  request: { params: caseIdParam },
  responses: {
    200: json(getLiteratureCaseResponse, "文献案卷详情与时间线"),
    ...errors(400, 401, 404, 500),
  },
});

export const getLiteratureCaseWhyRoute = route("user", {
  method: "get",
  path: `${CASE_ITEM}/why`,
  operationId: "getLiteratureCaseWhy",
  summary: "查询文献案卷四层（L1..L4）因果溯源视图",
  description:
    "将案卷内条目按 L1 触发信号、L2 规则与熔断判定、L3 球权与人工决策、L4 执行回执与核销四层组织返回。",
  tags: TAG,
  request: { params: caseIdParam },
  responses: {
    200: json(getLiteratureCaseWhyResponse, "四层因果溯源证据链"),
    ...errors(400, 401, 404, 500),
  },
});

export const tagLiteratureCaseFeedbackRoute = route("user", {
  method: "put",
  path: `${CASE_ITEM}/feedback`,
  operationId: "tagLiteratureCaseFeedback",
  summary: "对文献案卷标注人工现实反馈（有效处置 / 误报噪音）",
  description:
    "系统管理员或本工程管理员对案卷标注 valid 或 false_positive 并追加审计留痕（普通协作者回 403；本期仅留痕与筛选，不自动停用规则）。",
  tags: TAG,
  request: {
    params: caseIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: tagLiteratureCaseFeedbackRequest } },
    },
  },
  responses: {
    200: json(tagLiteratureCaseFeedbackResponse, "已更新案卷反馈标签"),
    ...errors(400, 401, 403, 404, 422, 500),
  },
});

export const updateLiteratureCaseTaxonomyRoute = route("user", {
  method: "patch",
  path: `${CASE_ITEM}/taxonomy`,
  operationId: "updateLiteratureCaseTaxonomy",
  summary: "校准文献案卷业务职能域与变更意图题材",
  description:
    "系统管理员或本工程管理员原位校准案卷业务职能域与/或变更意图题材，原子置 taxonomy_overridden=true 永久防止自动覆盖并追加 L3 审计事件（不可见回 404，普通协作者回 403）。",
  tags: TAG,
  request: {
    params: caseIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateLiteratureCaseTaxonomyRequest } },
    },
  },
  responses: {
    200: json(updateLiteratureCaseTaxonomyResponse, "已校准并锁定案卷三层分类"),
    ...errors(400, 401, 403, 404, 422, 500),
  },
});

export const listLiteratureTokensRoute = route("admin", {
  method: "get",
  path: TOKENS,
  operationId: "listLiteratureTokens",
  summary: "查询外部事件源 Bearer 令牌清单",
  description: "列出已签发的 nx_lit_ 事件源令牌元数据（可选按 source 过滤），绝不返回明文或散列。",
  tags: TAG,
  request: { query: listLiteratureTokensQuery },
  responses: {
    200: json(listLiteratureTokensResponse, "事件源令牌清单"),
    ...errors(400, 401, 403, 500),
  },
});

export const createLiteratureTokenRoute = route("admin", {
  method: "post",
  path: TOKENS,
  operationId: "createLiteratureToken",
  summary: "按事件源签发 nx_lit_ 256 位随机 Bearer 令牌",
  description:
    "为受控外部事件源签发 256 位随机熵 nx_lit_ Bearer 令牌，库内仅存 SHA-256 散列；完整明文 secret 仅本次 201 返回一次。",
  tags: TAG,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createLiteratureTokenRequest } },
    },
  },
  responses: {
    201: json(issuedLiteratureTokenResponse, "已签发事件源令牌与一次性明文"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const updateLiteratureTokenRoute = route("admin", {
  method: "patch",
  path: TOKEN_ITEM,
  operationId: "updateLiteratureToken",
  summary: "修改外部事件源令牌名称、缺省工程或两级限频",
  description: "局部更新令牌名称、缺省归属工程、每分钟限频或当日入库上限（事件源标识不可变）。",
  tags: TAG,
  request: {
    params: tokenIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateLiteratureTokenRequest } },
    },
  },
  responses: {
    200: json(singleLiteratureTokenResponse, "更新后的令牌元数据"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const rotateLiteratureTokenRoute = route("admin", {
  method: "post",
  path: `${TOKEN_ITEM}/rotate`,
  operationId: "rotateLiteratureToken",
  summary: "轮换外部事件源令牌密文",
  description:
    "生成新 nx_lit_ 密文并立即使旧密文失效；令牌编号、事件源、限频配置与当前窗口计数保持连续，新明文仅本次 200 返回一次。",
  tags: TAG,
  request: { params: tokenIdParam },
  responses: {
    200: json(issuedLiteratureTokenResponse, "轮换后的令牌与一次性新明文"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const revokeLiteratureTokenRoute = route("admin", {
  method: "delete",
  path: TOKEN_ITEM,
  operationId: "revokeLiteratureToken",
  summary: "吊销外部事件源令牌",
  description: "删除令牌记录并令其立即失效；已归档入库的历史文献案卷与条目永久保留不受影响。",
  tags: TAG,
  request: { params: tokenIdParam },
  responses: {
    200: json(okResponse, "已吊销"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const literatureContract = {
  name: "literature",
  routes: [
    getLiteratureFacetsRoute,
    listLiteratureCasesRoute,
    getLiteratureCaseRoute,
    getLiteratureCaseWhyRoute,
    tagLiteratureCaseFeedbackRoute,
    updateLiteratureCaseTaxonomyRoute,
    listLiteratureTokensRoute,
    createLiteratureTokenRoute,
    updateLiteratureTokenRoute,
    rotateLiteratureTokenRoute,
    revokeLiteratureTokenRoute,
  ],
} as const;
