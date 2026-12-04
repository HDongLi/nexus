import { describe, expect, it } from "vitest";
import {
  authoritySchema,
  auditSchema,
  backupSummarySchema,
  dataMapSchema,
  dataPathSchema,
  dataStateSchema,
  declarationSchema,
  locationSchema,
  projectDataSchema,
  sidecarSchema,
} from "./schemas.ts";
import { DEFAULT_TUNING } from "./shared.ts";
import { DECLARATION_REASONS, PENDING_REASON } from "./sentences.ts";
import { dataMapContract } from "./routes.ts";

/**
 * 八个接口形状都是严格对象、键不多不少（规格「几样形状」、设计 13「契约」）；调参的缺省值；访问级别。不碰数据库。
 */

const keysOf = (schema: { shape: Record<string, unknown> }): string[] =>
  Object.keys(schema.shape).sort();

describe("八个形状的键（规格的形状表）", () => {
  it("DataPath 三个键、Declaration 四个、Sidecar 两个、DataState 八个、Audit 三个、BackupSummary 四个、Location 十三个、ProjectData 五个", () => {
    expect(keysOf(dataPathSchema)).toEqual(["kind", "note", "path"]);
    expect(keysOf(declarationSchema)).toEqual(["commit", "paths", "reason", "source"]);
    expect(keysOf(sidecarSchema)).toEqual(["modifiedAt", "size"]);
    expect(keysOf(dataStateSchema)).toEqual([
      "isDir",
      "kind",
      "modifiedAt",
      "path",
      "reason",
      "sidecars",
      "size",
      "state",
    ]);
    expect(keysOf(auditSchema)).toEqual(["checkedAt", "findings", "reason"]);
    expect(keysOf(backupSummarySchema)).toEqual([
      "count",
      "lastFailedAt",
      "latestAt",
      "latestSize",
    ]);
    expect(keysOf(locationSchema)).toEqual([
      "audit",
      "backup",
      "bindingId",
      "declaration",
      "deployedAt",
      "deployedCommit",
      "enabled",
      "isAuthority",
      "measuredAt",
      "paths",
      "problem",
      "serverId",
      "serverName",
    ]);
    expect(keysOf(projectDataSchema)).toEqual([
      "authority",
      "displayName",
      "locations",
      "projectId",
      "slug",
    ]);
    expect(keysOf(authoritySchema)).toEqual(["serverId", "serverName", "state"]);
    expect(keysOf(dataMapSchema)).toEqual(["generatedAt", "projects"]);
  });

  it("严格对象：多一个键就不合形；source 五值、state 三值、authority 的 state 两值", () => {
    const declaration = { source: "deployed", commit: "a".repeat(40), paths: [], reason: "" };
    expect(declarationSchema.safeParse(declaration).success).toBe(true);
    expect(declarationSchema.safeParse({ ...declaration, extra: 1 }).success).toBe(false);
    expect(declarationSchema.safeParse({ ...declaration, commit: "abc" }).success).toBe(false);
    expect(
      dataPathSchema.safeParse({ path: "a.db", kind: "file", note: "", root: "/x" }).success,
    ).toBe(false);
    expect(
      authoritySchema.safeParse({ state: "single", serverId: "", serverName: "" }).success,
    ).toBe(true);
    expect(
      authoritySchema.safeParse({ state: "maybe", serverId: "", serverName: "" }).success,
    ).toBe(false);
  });

  it("一句人话各对各的：五种 source、还没有量到的那一句", () => {
    expect(DECLARATION_REASONS).toEqual({
      deployed: "",
      missing: "这一版没有声明数据路径",
      invalid: "这一版的数据声明不合形",
      unreadable: "声明读不出来，下一轮再试",
      not_deployed: "还没发成过，没有可读的声明",
    });
    expect(PENDING_REASON).toBe("还没有量到这一处，下一轮再试");
  });
});

describe("调参的缺省值（规格「未确定」的几个初值）", () => {
  it("测量 60 秒、审计 5 分钟、量文件 10 秒、审计 30 秒、并发 4、关停 2 秒、阈值 100 MB、声明 200 条", () => {
    expect(DEFAULT_TUNING).toEqual({
      measureRoundMs: 60_000,
      auditRoundMs: 300_000,
      measureTimeoutMs: 10_000,
      auditTimeoutMs: 30_000,
      concurrency: 4,
      shutdownWaitMs: 2_000,
      auditThresholdBytes: 100 * 1024 * 1024,
      pathsMax: 200,
    });
  });
});

describe("两条路由的声明（规格 DM-01）", () => {
  it("访问级别都是 user；路径是 /api/v1/data-map 和 /api/v1/data-map/refresh；没有第三条", () => {
    const routes = dataMapContract.routes.map((declared) => [
      declared.access,
      declared.route.method,
      declared.route.path,
    ]);
    expect(routes).toEqual([
      ["user", "get", "/api/v1/data-map"],
      ["user", "post", "/api/v1/data-map/refresh"],
    ]);
    expect(dataMapContract.name).toBe("data-map");
  });
});
