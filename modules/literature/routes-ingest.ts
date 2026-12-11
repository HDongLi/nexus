import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { ingestLiteratureEventRequest, ingestLiteratureEventResponse } from "./schemas.ts";

/**
 * R223 外部机器事件入库双路径纯数据声明（2026-12-10 T-0120，铁律 5、设计 3A §4.1 & §4.3）：
 * 标准路径 POST /api/v1/literature/ingest 与兼容路径 POST /api/event 均声明为 public，
 * 不向 OpenAPI securitySchemes 增加额外方案，保持顶层唯一 ["cookieSession"]；
 * 运行时由夹在 accessGuard 与 jsonBodyGuard 之间的 literatureIngestGuard 验 nx_lit_ Bearer 令牌与 256KiB 限体。
 */

const TAG = ["literature-ingest"];

const ingestSpec = {
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: ingestLiteratureEventRequest } },
    },
  },
  responses: {
    201: json(ingestLiteratureEventResponse, "外部事件已归卷入库"),
    200: json(ingestLiteratureEventResponse, "(source, externalId) 幂等命中，返回既有记录"),
    ...errors(400, 401, 403, 413, 422, 429, 500),
  },
} as const;

export const ingestLiteratureEventRoute = route("public", {
  method: "post",
  path: `${API_PREFIX}/literature/ingest`,
  operationId: "ingestLiteratureEvent",
  summary: "外部机器事件标准入库入口（R223）",
  description:
    "持 Authorization: Bearer nx_lit_... 256 位随机令牌归档外部探测或遥测事件；自动限体、限频、9 类凭据脱敏并按 (source, externalId) 幂等去重。",
  tags: TAG,
  ...ingestSpec,
});

export const ingestExternalEventCompatRoute = route("public", {
  method: "post",
  path: "/api/event",
  operationId: "ingestExternalEventCompat",
  summary: "外部机器事件兼容入库入口（R223）",
  description:
    "供监控桥（tools/kuma-bridge.ts）与外部探针兼容调用的 R223 事件入库入口，与 POST /api/v1/literature/ingest 共用同一套 nx_lit_ Bearer 守卫与脱敏幂等流水线。",
  tags: TAG,
  ...ingestSpec,
});

export const literatureIngestContract = {
  name: "literature-ingest",
  routes: [ingestLiteratureEventRoute, ingestExternalEventCompatRoute],
} as const;
