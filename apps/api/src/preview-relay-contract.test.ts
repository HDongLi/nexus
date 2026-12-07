import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultPreviewRoot, loadConfig, previewRelayTuningOf } from "./config.ts";
import { body, field, json, keysOf, namesOf, type Operation } from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 服务端预览中继契约、配置与边缘代理模板测试（PR-01、PR-02、PR-04、PR-19，2026-12-07）。
 * 纯静态校验生成的 OpenAPI 3.1 文档、环境变量校验与 nginx/vite 配置，不起数据库。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const PREVIEW_OPS: Array<[string, string, string]> = [
  ["/api/v1/previews", "get", "listPreviews"],
  ["/api/v1/projects/{projectId}/preview", "get", "getProjectPreview"],
  ["/api/v1/projects/{projectId}/preview/start", "post", "startProjectPreview"],
  ["/api/v1/projects/{projectId}/preview/stop", "post", "stopProjectPreview"],
  ["/api/v1/projects/{projectId}/preview/restart", "post", "restartProjectPreview"],
  ["/api/v1/projects/{projectId}/preview/version-check", "post", "checkProjectPreviewVersion"],
  ["/api/v1/projects/{projectId}/preview/log", "get", "readProjectPreviewLog"],
];

describe("7 条 OpenAPI 路由与唯一安全方案（PR-01、PR-02）", () => {
  it("7 条路由均为 user 级并挂 cookieSession，全文档 securitySchemes 仅含 cookieSession，/preview/* 不进契约", () => {
    expect(PREVIEW_OPS).toHaveLength(7);
    for (const [path, method, operationId] of PREVIEW_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("user");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }
    const schemes = Object.keys(doc.components?.securitySchemes ?? {});
    expect(schemes).toEqual(["cookieSession"]);
    for (const path of Object.keys(paths)) {
      expect(path.startsWith("/preview")).toBe(false);
    }
  });

  it("start 与 restart 请求体严格 additionalProperties: false，仅接受可选 UUID sandboxId", () => {
    for (const path of [
      "/api/v1/projects/{projectId}/preview/start",
      "/api/v1/projects/{projectId}/preview/restart",
    ]) {
      const reqSchema = body(op(path, "post"));
      expect(reqSchema.additionalProperties).toBe(false);
      expect(keysOf(reqSchema)).toEqual(["sandboxId"]);
    }
    expect(
      Object.keys(op("/api/v1/projects/{projectId}/preview/start", "post").responses).sort(),
    ).toEqual(["200", "202", "400", "401", "404", "409", "422", "500", "503"]);
  });
});

describe("严格响应形状与零内部字段泄露（PR-04）", () => {
  it("PreviewInstance 恰好 19 键、PreviewVersionCheck 恰好 5 键、PreviewLogTail 恰好 4 键", () => {
    const previewSchema = field(
      json(op("/api/v1/projects/{projectId}/preview", "get"), "200"),
      "preview",
    );
    expect(keysOf(previewSchema)).toEqual([
      "entryPath",
      "failureReason",
      "idleExpiresAt",
      "lastActiveAt",
      "latestCommit",
      "phase",
      "projectId",
      "runningCommit",
      "sandboxId",
      "slug",
      "stale",
      "startedAt",
      "startedById",
      "status",
      "stopReason",
      "stoppedAt",
      "targetKind",
      "targetRef",
      "updatedAt",
    ]);

    const versionSchema = field(
      json(op("/api/v1/projects/{projectId}/preview/version-check", "post"), "200"),
      "version",
    );
    expect(keysOf(versionSchema)).toEqual([
      "checkedAt",
      "latestCommit",
      "runningCommit",
      "stale",
      "targetRef",
    ]);

    const logSchema = field(
      json(op("/api/v1/projects/{projectId}/preview/log", "get"), "200"),
      "log",
    );
    expect(keysOf(logSchema)).toEqual(["text", "totalBytes", "truncated", "updatedAt"]);
  });

  it("全部 7 条路由的请求与响应 Schema 零 port/pid/path/root/command/env 键", () => {
    const forbidden = ["port", "pid", "path", "root", "command", "env"];
    for (const [path, method, operationId] of PREVIEW_OPS) {
      const names = namesOf(op(path, method));
      for (const key of forbidden) {
        expect(names, `${operationId} 不应出现 ${key}`).not.toContain(key);
      }
    }
  });
});

describe("PREVIEW_* 环境变量与边缘/开发代理配置（设计 D2、PR-19）", () => {
  it("PREVIEW_* 缺省值、换算与越界/端口跨度校验", () => {
    const def = loadConfig({});
    expect(def.PREVIEW_ROOT).toBe(join(".data", "previews"));
    expect(defaultPreviewRoot("/srv/nexus")).toBe(join("/srv/nexus", "previews"));
    expect(previewRelayTuningOf(def)).toEqual({
      portMin: 19100,
      portMax: 19299,
      maxInstances: 8,
      idleTimeoutMs: 30 * 60_000,
      buildTimeoutMs: 300_000,
      readyTimeoutMs: 90_000,
      maxBodyBytes: 20 * 1024 * 1024,
    });

    expect(loadConfig({ DATA_DIR: "/srv/data" }).PREVIEW_ROOT).toBe(join("/srv/data", "previews"));
    expect(loadConfig({ PREVIEW_ROOT: "/srv/custom-previews" }).PREVIEW_ROOT).toBe(
      "/srv/custom-previews",
    );
    expect(() => loadConfig({ PREVIEW_ROOT: "" })).toThrow(/PREVIEW_ROOT/);
    expect(() => loadConfig({ PREVIEW_PORT_MIN: "20000", PREVIEW_PORT_MAX: "20010" })).toThrow(
      /PREVIEW_PORT_MAX/,
    );

    for (const [k, v] of [
      ["PREVIEW_PORT_MIN", "80"],
      ["PREVIEW_PORT_MAX", "70000"],
      ["PREVIEW_MAX_INSTANCES", "0"],
      ["PREVIEW_MAX_INSTANCES", "65"],
      ["PREVIEW_IDLE_TIMEOUT_MINUTES", "4"],
      ["PREVIEW_BUILD_TIMEOUT_SECONDS", "9"],
      ["PREVIEW_READY_TIMEOUT_SECONDS", "4"],
      ["PREVIEW_MAX_BODY_MIB", "0"],
      ["PREVIEW_MAX_BODY_MIB", ""],
    ] as const) {
      expect(() => loadConfig({ [k]: v }), `${k}=${v}`).toThrow(new RegExp(k));
    }
  });

  it("edge.conf.example 与 apps/web/vite.config.ts 具备 /preview 代理段（含 WS 与不缓冲）", async () => {
    const nginx = await readFile(
      new URL("../../../infra/nginx/edge.conf.example", import.meta.url),
      "utf8",
    );
    const start = nginx.indexOf("location /preview/ {");
    expect(start).toBeGreaterThan(-1);
    const block = nginx.slice(start, nginx.indexOf("}", start) + 1);
    for (const directive of [
      "proxy_pass http://127.0.0.1:<隧道落点端口>;",
      "proxy_http_version 1.1;",
      "proxy_set_header Upgrade $http_upgrade;",
      "proxy_set_header Connection $http_connection;",
      "proxy_request_buffering off;",
      "proxy_buffering off;",
      "proxy_cache off;",
      "proxy_read_timeout 3600s;",
      "client_max_body_size 24m;",
    ]) {
      expect(block, `缺少指令 ${directive}`).toContain(directive);
    }

    const vite = await readFile(
      new URL("../../../apps/web/vite.config.ts", import.meta.url),
      "utf8",
    );
    expect(vite).toMatch(/"\/preview"\s*:\s*\{[^}]*changeOrigin:\s*false[^}]*ws:\s*true/u);
  });
});
