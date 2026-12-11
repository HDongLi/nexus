import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  approvalDecisionRequestSchema,
  approvalIdParamSchema,
  createCyberneticsRouteProposalRequestSchema,
  getCyberneticsRuleVersionsResponseSchema,
  listCyberneticsApprovalsQuerySchema,
  listCyberneticsApprovalsResponseSchema,
  listCyberneticsEvaluationsQuerySchema,
  listCyberneticsEvaluationsResponseSchema,
  listCyberneticsRulesResponseSchema,
  ruleIdParamSchema,
  singleApprovalResponseSchema,
  updateCyberneticsRuleRequestSchema,
  updateCyberneticsRuleResponseSchema,
} from "./schemas.ts";

/**
 * 控制芯核 8 条 HTTP 路由纯数据声明（2026-12-10 T-0121，设计 3B §4.4；铁律 1、5）。
 * 全部声明为 admin 级（cookieSession），仅在 all 与 dev 部署面挂载，prod 面统一回 404。
 */

const BASE = `${API_PREFIX}/cybernetics`;

export const listCyberneticsRulesRoute = route("admin", {
  method: "get",
  path: `${BASE}/rules`,
  operationId: "listCyberneticsRules",
  summary: "查询控制芯核版本化规则清单与活跃冷却计数",
  description: "返回全部规则当前版本配置及未过期冷却指纹数。",
  tags: ["cybernetics"],
  responses: {
    200: json(listCyberneticsRulesResponseSchema, "版本化规则清单与活跃冷却计数"),
    ...errors(401, 403, 500),
  },
});

export const getCyberneticsRuleVersionsRoute = route("admin", {
  method: "get",
  path: `${BASE}/rules/{ruleId}/versions`,
  operationId: "getCyberneticsRuleVersions",
  summary: "查询指定规则的不可变历史版本链",
  description: "按版本号降序返回指定规则的全部历史配置快照；规则不存在回 404。",
  tags: ["cybernetics"],
  request: {
    params: ruleIdParamSchema,
  },
  responses: {
    200: json(getCyberneticsRuleVersionsResponseSchema, "规则历史版本快照链"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const updateCyberneticsRuleRoute = route("admin", {
  method: "patch",
  path: `${BASE}/rules/{ruleId}`,
  operationId: "updateCyberneticsRule",
  summary: "更新控制芯核规则启停、冷却秒数或配置并生成新版本快照",
  description:
    "仅在实际发生变更时递增 version 并追加不可变快照；试图将 upsert_ai_gateway_route 的 requireApproval 设为 false 时回 422 cybernetics_gateway_approval_mandatory。",
  tags: ["cybernetics"],
  request: {
    params: ruleIdParamSchema,
    body: {
      required: true,
      content: { "application/json": { schema: updateCyberneticsRuleRequestSchema } },
    },
  },
  responses: {
    200: json(updateCyberneticsRuleResponseSchema, "更新后的规则状态"),
    ...errors(400, 401, 403, 404, 422, 500),
  },
});

export const listCyberneticsEvaluationsRoute = route("admin", {
  method: "get",
  path: `${BASE}/evaluations`,
  operationId: "listCyberneticsEvaluations",
  summary: "查询三道防循环硬熔断与自动执行审计记录",
  description: "按时间降序查看每次规则命中后的自动执行、待确认单生成或三道熔断拦截明细。",
  tags: ["cybernetics"],
  request: {
    query: listCyberneticsEvaluationsQuerySchema,
  },
  responses: {
    200: json(listCyberneticsEvaluationsResponseSchema, "规则评估与熔断审计列表"),
    ...errors(400, 401, 403, 500),
  },
});

export const listCyberneticsApprovalsRoute = route("admin", {
  method: "get",
  path: `${BASE}/approvals`,
  operationId: "listCyberneticsApprovals",
  summary: "查询控制芯核待确认单与历史裁决列表",
  description: "返回待系统管理员两步确认的模型路由切换确认单及当前在途待确认总数。",
  tags: ["cybernetics"],
  request: {
    query: listCyberneticsApprovalsQuerySchema,
  },
  responses: {
    200: json(listCyberneticsApprovalsResponseSchema, "待确认单列表与在途待确认计数"),
    ...errors(400, 401, 403, 500),
  },
});

export const createCyberneticsRouteProposalRoute = route("admin", {
  method: "post",
  path: `${BASE}/route-proposals`,
  operationId: "createCyberneticsRouteProposal",
  summary: "拟定跨面或本机 AI 网关模型路由切换确认单",
  description:
    "为目标节点与能力创建待确认的模型路由切换单；同一 (targetNode, capability) 已有在途确认单时回 409 cybernetics_approval_in_flight。",
  tags: ["cybernetics"],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createCyberneticsRouteProposalRequestSchema } },
    },
  },
  responses: {
    201: json(singleApprovalResponseSchema, "已创建待系统管理员两步确认的路由切换单"),
    ...errors(400, 401, 403, 409, 422, 500),
  },
});

export const approveCyberneticsApprovalRoute = route("admin", {
  method: "post",
  path: `${BASE}/approvals/{approvalId}/approve`,
  operationId: "approveCyberneticsApproval",
  summary: "两步确认批准待确认单并跨面签名下发生效",
  description:
    "执行 pending → executing → approved 两阶段原子 CAS 记真实 actorId，经跨面桥签名下发目标 Prod 节点调用 aiGateway.upsertRoute；远端失败安全退回 pending 并记脱敏 lastError。",
  tags: ["cybernetics"],
  request: {
    params: approvalIdParamSchema,
    body: {
      required: false,
      content: { "application/json": { schema: approvalDecisionRequestSchema } },
    },
  },
  responses: {
    200: json(singleApprovalResponseSchema, "已批准并生效的确认单"),
    ...errors(400, 401, 403, 404, 409, 422, 500, 502),
  },
});

export const rejectCyberneticsApprovalRoute = route("admin", {
  method: "post",
  path: `${BASE}/approvals/{approvalId}/reject`,
  operationId: "rejectCyberneticsApproval",
  summary: "驳回待确认单并归档结案",
  description: "将 pending 待确认单原子标记为 rejected，记录真实操作人与备注并发出核销事件。",
  tags: ["cybernetics"],
  request: {
    params: approvalIdParamSchema,
    body: {
      required: false,
      content: { "application/json": { schema: approvalDecisionRequestSchema } },
    },
  },
  responses: {
    200: json(singleApprovalResponseSchema, "已驳回的确认单"),
    ...errors(400, 401, 403, 404, 409, 422, 500),
  },
});

export const cyberneticsContract = {
  name: "cybernetics",
  routes: [
    listCyberneticsRulesRoute,
    getCyberneticsRuleVersionsRoute,
    updateCyberneticsRuleRoute,
    listCyberneticsEvaluationsRoute,
    listCyberneticsApprovalsRoute,
    createCyberneticsRouteProposalRoute,
    approveCyberneticsApprovalRoute,
    rejectCyberneticsApprovalRoute,
  ],
} as const;
