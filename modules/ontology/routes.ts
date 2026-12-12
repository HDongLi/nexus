import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  ONTOLOGY_OBJECT_ID_MAX_LENGTH,
  ontologyLifecycleStateSchema,
  ontologyObjectTypeSchema,
  ontologyRelationSchema,
  ontologyUriSchema,
} from "@nexus/ontology";
import { z } from "zod";

/**
 * 企业纯粹客观语义本体（Is）三条只读 HTTP 路由声明（2026-12-12 T-0134，铁律 1 & 5、设计 §2.2.3）。
 * 严守休谟法则与纯数据契约：仅依赖 @nexus/http-kit、@nexus/ontology 与 zod；
 * 全部为只读 GET user 级路由，静态路径 summary、objects 严格排在参数路径 objects/{objectType}/{objectId} 之前。
 */

const BASE = `${API_PREFIX}/ontology`;
const TAG = ["ontology"];

const uuid = z.string().uuid();
const datetime = z.iso.datetime();
const nonNegInt = z.number().int().min(0);
const CONTROL_OR_SPACE_RE = /[\p{Cc}\u{2028}\u{2029}\s]/u;

export const ontologyAttributesSchema = z.record(z.string(), z.unknown());

export const ontologyObjectViewSchema = z.strictObject({
  uri: ontologyUriSchema,
  objectType: ontologyObjectTypeSchema,
  objectId: z.string().min(1).max(ONTOLOGY_OBJECT_ID_MAX_LENGTH),
  projectId: uuid.nullable(),
  title: z.string(),
  subtitle: z.string(),
  lifecycleState: ontologyLifecycleStateSchema,
  attributes: ontologyAttributesSchema,
  firstEventId: nonNegInt,
  lastEventId: nonNegInt,
  createdAt: datetime,
  updatedAt: datetime,
});

export const ontologyNeighborSummarySchema = z.strictObject({
  uri: ontologyUriSchema,
  objectType: ontologyObjectTypeSchema,
  objectId: z.string().min(1).max(ONTOLOGY_OBJECT_ID_MAX_LENGTH),
  title: z.string(),
  subtitle: z.string(),
  lifecycleState: ontologyLifecycleStateSchema,
});

export const ontologyNeighborEdgeViewSchema = z.strictObject({
  fromUri: ontologyUriSchema,
  relation: ontologyRelationSchema,
  toUri: ontologyUriSchema,
  lifecycleState: ontologyLifecycleStateSchema,
  projectId: uuid.nullable(),
  attributes: ontologyAttributesSchema,
  firstEventId: nonNegInt,
  lastEventId: nonNegInt,
  createdAt: datetime,
  updatedAt: datetime,
  neighbor: ontologyNeighborSummarySchema,
});

export const ontologySnapshotViewSchema = z.strictObject({
  id: z.number().int().min(1),
  uri: ontologyUriSchema,
  eventId: nonNegInt,
  eventType: z.string().min(1),
  lifecycleState: ontologyLifecycleStateSchema,
  title: z.string(),
  attributes: ontologyAttributesSchema,
  summary: z.string(),
  occurredAt: datetime,
});

export const ontologyLifecycleCountsSchema = z.strictObject({
  active: nonNegInt,
  retired: nonNegInt,
});

export const ontologyByObjectTypeSchema = z.strictObject({
  project: ontologyLifecycleCountsSchema,
  host: ontologyLifecycleCountsSchema,
  release: ontologyLifecycleCountsSchema,
  feedback: ontologyLifecycleCountsSchema,
  sandbox: ontologyLifecycleCountsSchema,
  ai_route: ontologyLifecycleCountsSchema,
  mcp_server: ontologyLifecycleCountsSchema,
  skill: ontologyLifecycleCountsSchema,
  agent_role: ontologyLifecycleCountsSchema,
  external: ontologyLifecycleCountsSchema,
});

export const ontologyByRelationSchema = z.strictObject({
  deployed_on: nonNegInt,
  bound_to: nonNegInt,
  governed_by: nonNegInt,
  exposes_tool: nonNegInt,
  routes_via: nonNegInt,
  collaborates_with: nonNegInt,
});

export const getOntologySummaryResponse = z.strictObject({
  totalObjects: nonNegInt,
  activeObjects: nonNegInt,
  retiredObjects: nonNegInt,
  totalActiveEdges: nonNegInt,
  byObjectType: ontologyByObjectTypeSchema,
  byRelation: ontologyByRelationSchema,
  lastProjectedEventId: nonNegInt,
});

export const listOntologyObjectsQuery = z.strictObject({
  objectType: ontologyObjectTypeSchema.optional(),
  lifecycleState: ontologyLifecycleStateSchema.optional(),
  projectId: uuid.optional(),
  relation: ontologyRelationSchema.optional(),
  q: z
    .string()
    .max(200)
    .refine((val) => !val.includes("\u0000"), "检索关键词不能包含空字符")
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const listOntologyObjectsResponse = z.strictObject({
  items: z.array(ontologyObjectViewSchema),
});

export const getOntologyObjectParams = z.strictObject({
  objectType: ontologyObjectTypeSchema,
  objectId: z
    .string()
    .min(1)
    .max(ONTOLOGY_OBJECT_ID_MAX_LENGTH)
    .refine((val) => !CONTROL_OR_SPACE_RE.test(val), "实体标识不能包含空白或控制字符"),
});

export const getOntologyObjectResponse = z.strictObject({
  object: ontologyObjectViewSchema,
  outgoingEdges: z.array(ontologyNeighborEdgeViewSchema),
  incomingEdges: z.array(ontologyNeighborEdgeViewSchema),
  snapshots: z.array(ontologySnapshotViewSchema),
});

export const getOntologySummaryRoute = route("user", {
  method: "get",
  path: `${BASE}/summary`,
  operationId: "getOntologySummary",
  summary: "查询客观语义本体规模与 O2O 关系谓词分布摘要",
  description:
    "在调用方两级管理员可见范围内统计十类客观实体活跃/退役计数、六类 O2O 活跃关系边分布与投影游标位置。",
  tags: TAG,
  responses: {
    200: json(getOntologySummaryResponse, "客观本体规模与谓词分布摘要"),
    ...errors(401, 500),
  },
});

export const listOntologyObjectsRoute = route("user", {
  method: "get",
  path: `${BASE}/objects`,
  operationId: "listOntologyObjects",
  summary: "检索可见客观本体实体列表",
  description:
    "支持按实体类型、生命周期状态、所属工程、关联活跃 O2O 关系谓词与关键词筛选规范 nx://<type>/<id> 延续体。",
  tags: TAG,
  request: { query: listOntologyObjectsQuery },
  responses: {
    200: json(listOntologyObjectsResponse, "客观本体实体列表"),
    ...errors(400, 401, 500),
  },
});

export const getOntologyObjectRoute = route("user", {
  method: "get",
  path: `${BASE}/objects/{objectType}/{objectId}`,
  operationId: "getOntologyObject",
  summary: "查询单个客观本体实体详情、一跳 O2O 关系邻居与快照时间线",
  description:
    "返回指定 nx://<objectType>/<objectId> 的客观属性、附带对端摘要的一跳出边与入边以及不可篡改状态变迁快照；不存在或不在调用方可见域内回 404 ontology_object_not_found。",
  tags: TAG,
  request: { params: getOntologyObjectParams },
  responses: {
    200: json(getOntologyObjectResponse, "客观本体实体详情与一跳邻居图"),
    ...errors(400, 401, 404, 500),
  },
});

export const ontologyContract = {
  name: "ontology",
  routes: [getOntologySummaryRoute, listOntologyObjectsRoute, getOntologyObjectRoute],
} as const;
