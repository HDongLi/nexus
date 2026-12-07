import { describe, expect, it } from "vitest";
import {
  body,
  core,
  field,
  fieldNames,
  json,
  keysOf,
  literal,
  namesOf,
  paramsOf,
  requiredOf,
  type Operation,
  type Schema,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 异地容灾与外部存活监控定制扩展契约测试（规格 DR-01..DR-05；设计 P6 §2.1）。
 * 只读生成的 OpenAPI 3.1 文档，不起数据库：验证六条 admin 路由与唯一安全方案、
 * 八个严格形状精确键集、409 联合冲突体、旧路径不存在与零敏感字段名外泄。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

const CAPABILITIES = "/api/v1/extensions/capabilities";
const DR_STATUS = "/api/v1/dr/status";
const DR_RUNS = "/api/v1/dr/runs";
const DR_RUN_DETAIL = "/api/v1/dr/runs/{runId}";
const UPTIME_STATUS = "/api/v1/extensions/uptime/status";

const op = (path: string, method: string): Operation => {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
};

const at = (schema: Schema, ...steps: string[]): Schema => {
  let current = core(schema);
  for (const step of steps) {
    current = core(step === "[]" ? (current.items as Schema) : field(current, step));
  }
  return current;
};

const strict = (schema: Schema, keys: string[], label: string): void => {
  expect(keysOf(schema), label).toEqual(keys);
  expect(requiredOf(schema).sort(), `${label} 的 required`).toEqual(keys);
  expect(schema.additionalProperties, `${label} 的 additionalProperties`).toBe(false);
};

describe("六条管理级路由、唯一安全方案与旧路径排除（规格 DR-01..DR-03）", () => {
  const routes = [
    [CAPABILITIES, "get", "getExtensionCapabilities"],
    [DR_STATUS, "get", "getDrStatus"],
    [DR_RUNS, "post", "startDrRun"],
    [DR_RUNS, "get", "listDrRuns"],
    [DR_RUN_DETAIL, "get", "getDrRun"],
    [UPTIME_STATUS, "get", "getUptimeStatus"],
  ] as const;

  it("六条路由 x-auth 全为 admin 且挂 cookieSession，全文档唯一 securityScheme 仍为 cookieSession", () => {
    const schemes = Object.keys(doc.components?.securitySchemes ?? {});
    expect(schemes).toEqual(["cookieSession"]);

    for (const [path, method, operationId] of routes) {
      const operation = op(path, method);
      expect(operation["x-auth"], operationId).toBe("admin");
      expect(operation.operationId).toBe(operationId);
      expect(operation.security).toEqual([{ cookieSession: [] }]);
    }

    const allowed = new Set<string>(routes.map(([p, m]) => `${m} ${p}`));
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, raw] of Object.entries(item as Record<string, unknown>)) {
        if ((raw as Operation).tags?.includes("dr-extension")) {
          expect(allowed.has(`${method} ${path}`), `未预期扩展路由 ${method} ${path}`).toBe(true);
        }
      }
    }
    expect(doc.tags).toContainEqual({ name: "dr-extension" });
  });

  it("旧路径不在契约中（规格 DR-03）", () => {
    for (const legacy of [
      "/api/backup/dr-status",
      "/api/backup/dr-run",
      "/api/backup/dr-job",
      "/api/platform/kuma",
    ]) {
      expect(paths[legacy], legacy).toBeUndefined();
    }
  });

  it("请求入参与响应状态码完整匹配设计 §2.1，POST /dr/runs 409 含双码联合与 runningRunId", () => {
    expect(paramsOf(op(CAPABILITIES, "get"))).toEqual([]);
    expect(paramsOf(op(DR_STATUS, "get"))).toEqual([]);
    expect(paramsOf(op(DR_RUNS, "get"))).toEqual([["limit", "query", false]]);
    expect(paramsOf(op(DR_RUN_DETAIL, "get"))).toEqual([["runId", "path", true]]);
    expect(paramsOf(op(UPTIME_STATUS, "get"))).toEqual([["refresh", "query", false]]);

    const startOp = op(DR_RUNS, "post");
    expect(startOp.requestBody?.required).toBe(false);
    expect(keysOf(body(startOp))).toEqual(["force", "projectId"]);
    expect(body(startOp).additionalProperties).toBe(false);

    expect(Object.keys(op(CAPABILITIES, "get").responses).sort()).toEqual([
      "200",
      "401",
      "403",
      "500",
    ]);
    expect(Object.keys(op(DR_STATUS, "get").responses).sort()).toEqual([
      "200",
      "401",
      "403",
      "500",
    ]);
    expect(Object.keys(startOp.responses).sort()).toEqual([
      "202",
      "400",
      "401",
      "403",
      "404",
      "409",
      "500",
    ]);
    expect(Object.keys(op(DR_RUNS, "get").responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "500",
    ]);
    expect(Object.keys(op(DR_RUN_DETAIL, "get").responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "500",
    ]);
    expect(Object.keys(op(UPTIME_STATUS, "get").responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "500",
    ]);

    const conflict = json(startOp, "409");
    const variants = (conflict.anyOf as Schema[] | undefined) ?? [];
    expect(variants).toHaveLength(2);
    const codes = variants.map((variant) => literal(at(variant, "error", "code"))).sort();
    expect(codes).toEqual(["dr_already_running", "dr_no_artifacts"]);
    const runningVariant = variants.find(
      (v) => literal(at(v, "error", "code")) === "dr_already_running",
    )!;
    strict(at(runningVariant, "error", "details"), ["runningRunId"], "409 details");
  });
});

describe("八个严格响应形状与 targetKind 排除 registry（规格「形状定义」、DR-05）", () => {
  const capRoot = json(op(CAPABILITIES, "get"), "200");
  const statusRoot = json(op(DR_STATUS, "get"), "200");
  const runsRoot = json(op(DR_RUNS, "get"), "200");
  const runDetailRoot = json(op(DR_RUN_DETAIL, "get"), "200");
  const startRoot = json(op(DR_RUNS, "post"), "202");
  const uptimeRoot = json(op(UPTIME_STATUS, "get"), "200");

  it("核对 8 个形状精确键集与 additionalProperties: false", () => {
    strict(capRoot, ["dr", "uptime"], "ExtensionCapabilities");
    strict(at(capRoot, "dr"), ["enabled", "provider"], "CapabilityEntry.dr");
    strict(at(capRoot, "uptime"), ["enabled", "provider"], "CapabilityEntry.uptime");

    strict(
      statusRoot,
      [
        "eligibleArtifactCount",
        "hasNewerBackup",
        "keepCopies",
        "lastFailedAt",
        "lastRun",
        "lastSucceededAt",
        "latestBackupAt",
        "pendingArtifactCount",
        "runningRunId",
        "stale",
        "staleThresholdHours",
        "target",
      ],
      "DrStatus",
    );
    strict(at(statusRoot, "target"), ["bucket", "prefix", "provider", "region"], "DrTargetSummary");

    const runKeys = [
      "completedItems",
      "createdById",
      "currentLabel",
      "failedCount",
      "finishedAt",
      "force",
      "id",
      "projectId",
      "provider",
      "skippedCount",
      "startedAt",
      "status",
      "succeededCount",
      "summary",
      "totalBytes",
      "totalItems",
      "trigger",
      "uploadedBytes",
    ];
    expect(runKeys).toHaveLength(18);
    strict(runsRoot, ["runs"], "DrRunList");
    strict(at(runsRoot, "runs", "[]"), runKeys, "DrRun");
    strict(startRoot, ["run"], "StartDrRunResponse");
    strict(at(startRoot, "run"), runKeys, "StartDrRunResponse.run");
    strict(runDetailRoot, ["items", "run"], "DrRunDetail");
    strict(at(runDetailRoot, "run"), runKeys, "DrRunDetail.run");

    const itemSchema = at(runDetailRoot, "items", "[]");
    strict(
      itemSchema,
      [
        "artifactId",
        "bindingId",
        "declaredPath",
        "fileName",
        "finishedAt",
        "id",
        "projectId",
        "reason",
        "serverId",
        "sha256",
        "sizeBytes",
        "status",
        "targetKind",
      ],
      "DrItem",
    );
    expect(field(itemSchema, "targetKind").enum).toEqual(["db", "file", "dir"]);

    strict(
      uptimeRoot,
      ["cached", "fetchedAt", "monitors", "provider", "reason", "state", "summary"],
      "UptimeStatus",
    );
    strict(at(uptimeRoot, "summary"), ["degraded", "down", "total", "up"], "UptimeSummary");
    strict(
      at(uptimeRoot, "monitors", "[]"),
      ["checkedAt", "group", "id", "name", "pingMs", "status", "uptime24h"],
      "UptimeMonitorItem",
    );
  });
});

describe("零凭据、零内网路径与零原文外泄（规格 DR-04）", () => {
  const FORBIDDEN = /secret|key|token|password|endpoint|url|root|dir|stderr|stdout/i;

  it("六条路由契约字段零敏感/URL/路径/输出键（仅允许 declaredPath 含 path）", () => {
    const operations = [
      op(CAPABILITIES, "get"),
      op(DR_STATUS, "get"),
      op(DR_RUNS, "post"),
      op(DR_RUNS, "get"),
      op(DR_RUN_DETAIL, "get"),
      op(UPTIME_STATUS, "get"),
    ];
    for (const operation of operations) {
      const allNames = namesOf(operation);
      expect(
        allNames.filter((name) => FORBIDDEN.test(name)),
        operation.operationId,
      ).toEqual([]);
      const okSchema = json(operation, operation.operationId === "startDrRun" ? "202" : "200");
      const respFields = [...new Set(fieldNames(okSchema))];
      expect(respFields.filter((name) => /path/i.test(name)).sort(), operation.operationId).toEqual(
        respFields.includes("declaredPath") ? ["declaredPath"] : [],
      );
    }
  });
});
