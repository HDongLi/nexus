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
 * 备份模块契约测试（规格 BK-01..BK-05；设计 P3「契约」）。
 * 只读生成的 OpenAPI 文档，不起数据库：验证五条 admin 路由、严格形状键数、409 runningRunId、
 * 无下载/删除产物路由、无旧路径残留、响应字段零路径/凭据/stderr 外泄。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};
const BASE = "/api/v1/backups";
const STATUS = `${BASE}/status`;
const ARTIFACTS = `${BASE}/artifacts`;
const RUNS = `${BASE}/runs`;
const RUN_DETAIL = `${BASE}/runs/{runId}`;
const RUN_START = `${BASE}/run`;

const op = (path: string, method: string): Operation => {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
};

const at = (schema: Schema, ...steps: string[]): Schema => {
  let current = core(schema);
  for (const step of steps)
    current = core(step === "[]" ? (current.items as Schema) : field(current, step));
  return current;
};

const strict = (schema: Schema, keys: string[], label: string): void => {
  expect(keysOf(schema), label).toEqual(keys);
  expect(requiredOf(schema).sort(), `${label} 的 required`).toEqual(keys);
  expect(schema.additionalProperties, `${label} 的 additionalProperties`).toBe(false);
};

describe("五条管理路由与旧路径不保留（规格 BK-01、BK-03）", () => {
  const routes = [
    [STATUS, "get", "getBackupStatus"],
    [ARTIFACTS, "get", "listBackupArtifacts"],
    [RUNS, "get", "listBackupRuns"],
    [RUN_DETAIL, "get", "getBackupRun"],
    [RUN_START, "post", "startBackupRun"],
  ] as const;

  it("五条路由 x-auth 全为 admin、带 cookieSession 鉴权、无下载或删除路由", () => {
    for (const [path, method, operationId] of routes) {
      const operation = op(path, method);
      expect(operation["x-auth"], operationId).toBe("admin");
      expect(operation.operationId).toBe(operationId);
      expect(operation.security).toEqual([{ cookieSession: [] }]);
    }
    const allowed = new Set<string>(routes.map(([p]) => p));
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, raw] of Object.entries(item as Record<string, unknown>)) {
        if ((raw as Operation).tags?.includes("backup")) {
          expect(allowed.has(path), `未预期备份路由 ${method} ${path}`).toBe(true);
        }
      }
    }
    expect(Object.keys(paths[ARTIFACTS] as Record<string, unknown>)).toEqual(["get"]);
    expect(doc.tags).toContainEqual({ name: "backup" });
  });

  it("旧路径不在契约里（规格 BK-03）", () => {
    const legacy = [
      "/api/backup/list",
      "/api/backup/run",
      "/api/backup/dr-status",
      "/api/backup/dr-run",
      "/api/backup/dr-job",
      "/api/data/pull",
      "/api/data/snap_manifest",
      "/api/data/snap_chunk",
      "/api/data/dir_manifest",
    ];
    for (const path of legacy) {
      expect(paths[path], path).toBeUndefined();
    }
  });

  it("请求入参与状态码声明符合设计 P3 契约表，409 带 details.runningRunId", () => {
    expect(paramsOf(op(STATUS, "get"))).toEqual([]);
    expect(
      paramsOf(op(ARTIFACTS, "get"))
        .map(([n]) => n)
        .sort(),
    ).toEqual(["bindingId", "includePruned", "limit", "projectId", "serverId"]);
    expect(paramsOf(op(RUNS, "get"))).toEqual([["limit", "query", false]]);
    expect(paramsOf(op(RUN_DETAIL, "get"))).toEqual([["runId", "path", true]]);

    const startOp = op(RUN_START, "post");
    expect(startOp.requestBody?.required).toBe(false);
    expect(keysOf(body(startOp))).toEqual(["bindingId", "projectId", "scope"]);
    expect(body(startOp).additionalProperties).toBe(false);

    expect(Object.keys(op(STATUS, "get").responses).sort()).toEqual(["200", "401", "403", "500"]);
    expect(Object.keys(op(ARTIFACTS, "get").responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "500",
    ]);
    expect(Object.keys(op(RUNS, "get").responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "500",
    ]);
    expect(Object.keys(op(RUN_DETAIL, "get").responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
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

    const conflict = json(startOp, "409");
    const details = at(conflict, "error", "details");
    strict(details, ["runningRunId"], "409 details");
    expect(field(details, "runningRunId")).toMatchObject({ type: "string", format: "uuid" });
  });
});

describe("六个形状与五条路由响应均为严格对象（规格「形状定义」）", () => {
  const statusRoot = json(op(STATUS, "get"), "200");
  const artifactsRoot = json(op(ARTIFACTS, "get"), "200");
  const runsRoot = json(op(RUNS, "get"), "200");
  const runDetailRoot = json(op(RUN_DETAIL, "get"), "200");
  const startRoot = json(op(RUN_START, "post"), "202");

  it("核对每个形状的严格键集", () => {
    strict(
      statusRoot,
      [
        "bindings",
        "failedBindingCount",
        "keepCount",
        "registry",
        "runningRunId",
        "schedule",
        "staleCount",
        "staleThresholdHours",
      ],
      "BackupStatus",
    );
    strict(
      at(statusRoot, "schedule"),
      ["enabled", "hour", "minute", "nextRunAt"],
      "BackupScheduleInfo",
    );
    strict(
      at(statusRoot, "bindings", "[]"),
      [
        "bindingId",
        "count",
        "enabled",
        "lastFailedAt",
        "latestAt",
        "latestSize",
        "projectId",
        "serverId",
        "stale",
      ],
      "BackupBindingStatus",
    );
    strict(
      at(statusRoot, "registry"),
      ["count", "enabled", "keepCount", "lastFailedAt", "latestAt", "latestSize", "stale"],
      "RegistryBackupStatus",
    );
    strict(artifactsRoot, ["artifacts", "keepCount"], "ArtifactsList");
    strict(
      at(artifactsRoot, "artifacts", "[]"),
      [
        "bindingId",
        "createdAt",
        "declaredPath",
        "fileName",
        "id",
        "projectId",
        "prunedAt",
        "runId",
        "serverId",
        "sha256",
        "sizeBytes",
        "status",
        "targetKind",
      ],
      "BackupArtifact",
    );
    strict(runsRoot, ["runs"], "RunsList");
    const runKeys = [
      "createdById",
      "failedCount",
      "finishedAt",
      "id",
      "scope",
      "skippedCount",
      "startedAt",
      "status",
      "succeededCount",
      "summary",
      "totalBytes",
      "trigger",
    ];
    strict(at(runsRoot, "runs", "[]"), runKeys, "BackupRun");
    strict(runDetailRoot, ["items", "run"], "RunDetail");
    strict(at(runDetailRoot, "run"), runKeys, "RunDetail.run");
    strict(
      at(runDetailRoot, "items", "[]"),
      [
        "artifactId",
        "bindingId",
        "declaredPath",
        "finishedAt",
        "id",
        "projectId",
        "reason",
        "serverId",
        "sizeBytes",
        "status",
        "targetKind",
      ],
      "BackupItem",
    );
    strict(startRoot, ["run"], "StartRunResponse");
    strict(at(startRoot, "run"), runKeys, "StartRunResponse.run");
  });

  it("可空时间字段为 ISO datetime 或空串", () => {
    const finishedAt = field(at(runsRoot, "runs", "[]"), "finishedAt");
    const members = (finishedAt.anyOf as Schema[] | undefined) ?? [];
    expect(members.some((m) => m.type === "string" && m.format === "date-time")).toBe(true);
    expect(members.some((m) => m.type === "string" && literal(m) === "")).toBe(true);
  });
});

describe("零路径、零凭据、零原文外泄（规格 BK-04）", () => {
  const FORBIDDEN = /password|secret|key|token|stderr|stdout|root|dir|host|port|user|command/i;

  it("五条路由响应与请求字段无敏感/路径/命令输出键，仅允许 declaredPath 含 path", () => {
    const operations = [
      op(STATUS, "get"),
      op(ARTIFACTS, "get"),
      op(RUNS, "get"),
      op(RUN_DETAIL, "get"),
      op(RUN_START, "post"),
    ];
    for (const operation of operations) {
      const allNames = namesOf(operation);
      expect(
        allNames.filter((name) => FORBIDDEN.test(name)),
        operation.operationId,
      ).toEqual([]);
      const okSchema = json(operation, operation.operationId === "startBackupRun" ? "202" : "200");
      const respFields = [...new Set(fieldNames(okSchema))];
      expect(respFields.filter((name) => /path/i.test(name)).sort(), operation.operationId).toEqual(
        respFields.includes("declaredPath") ? ["declaredPath"] : [],
      );
    }
  });
});
