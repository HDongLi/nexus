import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  createTopologyEdgeRequest,
  createTopologyEdgeResponse,
  createTopologyNodeRequest,
  deleteTopologyEdgeResponse,
  deleteTopologyNodeResponse,
  dispatchTopologyTaskRequest,
  dispatchTopologyTaskResponse,
  getAgentTopologyResponse,
  getTopologyLineageResponse,
  mutateTopologyNodeResponse,
  topologyEdgeIdParam,
  topologyNodeIdParam,
  topologyProjectIdParam,
  updateTopologyNodeRequest,
} from "./schemas.ts";

/**
 * 组织拓扑模块 9 条 HTTP 路由纯数据声明（2026-12-11 T-0129，铁律 1 & 5、设计 §4.1）。
 * 仅在 all 与 dev 面挂载，纯 prod 面统一回 404；nodes/{nodeId}/lineage 严格排在 nodes/{nodeId} 之前。
 */

const BASE = `${API_PREFIX}/agent-topology`;
const TAG = ["agent-topology"];

export const getAgentTopologyRoute = route("admin", {
  method: "get",
  path: BASE,
  operationId: "getAgentTopology",
  summary: "读取全系统职能组织拓扑全图与汇总统计",
  description:
    "系统管理员读取全部跨工程职能节点、实时物化的在册工程叶子节点、有效管辖/协同连线及四层限深与零常驻进程统计。",
  tags: TAG,
  responses: {
    200: json(getAgentTopologyResponse, "组织拓扑全图与统计快照"),
    ...errors(401, 403, 500),
  },
});

export const dispatchAgentTopologyTaskRoute = route("admin", {
  method: "post",
  path: `${BASE}/dispatch`,
  operationId: "dispatchAgentTopologyTask",
  summary: "受 @nexus/stalker 8×8 言行矩阵与 hop<=3 管辖的组织拓扑派单",
  description:
    "校验节点存活启用、hop <= 3 硬熔断、直接拓扑连线与方向切片及 @nexus/stalker 言行合法性，合并目标节点继承规约后入队并联动 Stalker 与 Literature。",
  tags: TAG,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: dispatchTopologyTaskRequest } },
    },
  },
  responses: {
    201: json(dispatchTopologyTaskResponse, "受控拓扑任务已新建入队"),
    200: json(dispatchTopologyTaskResponse, "判重键幂等命中既有在途任务"),
    ...errors(400, 401, 403, 404, 409, 422, 500),
  },
});

export const createAgentTopologyEdgeRoute = route("admin", {
  method: "post",
  path: `${BASE}/edges`,
  operationId: "createAgentTopologyEdge",
  summary: "新增纵向管辖继承边或横向平级协同边",
  description:
    "在排他锁事务内校验自环禁令、工程叶子禁作管辖源、双工程禁私连协同、纵横互斥、DAG 零环路与最大层级深度 level <= 4。",
  tags: TAG,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createTopologyEdgeRequest } },
    },
  },
  responses: {
    201: json(createTopologyEdgeResponse, "拓扑连线已创建"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const deleteAgentTopologyEdgeRoute = route("admin", {
  method: "delete",
  path: `${BASE}/edges/{edgeId}`,
  operationId: "deleteAgentTopologyEdge",
  summary: "删除指定组织拓扑连线",
  description: "移除指定的管辖继承边或横向协同边；不存在回 404。",
  tags: TAG,
  request: { params: topologyEdgeIdParam },
  responses: {
    200: json(deleteTopologyEdgeResponse, "拓扑连线已删除"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const getProjectAgentTopologyLineageRoute = route("user", {
  method: "get",
  path: `${BASE}/projects/{projectId}/lineage`,
  operationId: "getProjectAgentTopologyLineage",
  summary: "查询指定工程的自顶向下继承规约血缘与横向协同节点",
  description:
    "两级管理员共享读口：系统管理员或本工程管理员回 200；具备本工程编辑权但非工程管理员回 403；工程不存在或无关用户统一回 404。",
  tags: TAG,
  request: { params: topologyProjectIdParam },
  responses: {
    200: json(getTopologyLineageResponse, "工程有效继承规约血缘与横向协同节点"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const createAgentTopologyNodeRoute = route("admin", {
  method: "post",
  path: `${BASE}/nodes`,
  operationId: "createAgentTopologyNode",
  summary: "新建跨工程职能 Agent 拓扑节点",
  description:
    "创建五类跨工程职能节点（func:<uuid>），职责宪章摘要经 inspection 凭据安检；重名回 409，凭据阻断或宿主工程不存在回 422。",
  tags: TAG,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createTopologyNodeRequest } },
    },
  },
  responses: {
    201: json(mutateTopologyNodeResponse, "跨工程职能节点已创建"),
    ...errors(400, 401, 403, 409, 422, 500),
  },
});

export const getNodeAgentTopologyLineageRoute = route("user", {
  method: "get",
  path: `${BASE}/nodes/{nodeId}/lineage`,
  operationId: "getNodeAgentTopologyLineage",
  summary: "查询通用拓扑节点的自顶向下继承规约血缘",
  description:
    "当 nodeId 为 project:<projectId> 时复用工程两级管理员门禁；当 nodeId 为 func:<uuid> 时仅系统管理员可读（非系统管理员回 403，不存在回 404）。",
  tags: TAG,
  request: { params: topologyNodeIdParam },
  responses: {
    200: json(getTopologyLineageResponse, "节点有效继承规约血缘与横向协同节点"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const updateAgentTopologyNodeRoute = route("admin", {
  method: "patch",
  path: `${BASE}/nodes/{nodeId}`,
  operationId: "updateAgentTopologyNode",
  summary: "更新跨工程职能节点属性或启停状态",
  description:
    "至少提供 1 个修改字段；原值重发幂等零写零事件回 200；针对自动物化的 project:* 节点回 400 topology_project_node_immutable。",
  tags: TAG,
  request: {
    params: topologyNodeIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateTopologyNodeRequest } },
    },
  },
  responses: {
    200: json(mutateTopologyNodeResponse, "跨工程职能节点已更新"),
    ...errors(400, 401, 403, 404, 409, 422, 500),
  },
});

export const deleteAgentTopologyNodeRoute = route("admin", {
  method: "delete",
  path: `${BASE}/nodes/{nodeId}`,
  operationId: "deleteAgentTopologyNode",
  summary: "删除跨工程职能节点并同事务清理关联连线",
  description:
    "删除指定职能节点并同事务级联移除其全部入边与出边；针对自动物化的 project:* 节点回 400 topology_project_node_immutable。",
  tags: TAG,
  request: { params: topologyNodeIdParam },
  responses: {
    200: json(deleteTopologyNodeResponse, "跨工程职能节点及关联连线已删除"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const agentTopologyContract = {
  name: "agent-topology",
  routes: [
    getAgentTopologyRoute,
    dispatchAgentTopologyTaskRoute,
    createAgentTopologyEdgeRoute,
    deleteAgentTopologyEdgeRoute,
    getProjectAgentTopologyLineageRoute,
    createAgentTopologyNodeRoute,
    getNodeAgentTopologyLineageRoute,
    updateAgentTopologyNodeRoute,
    deleteAgentTopologyNodeRoute,
  ],
} as const;
