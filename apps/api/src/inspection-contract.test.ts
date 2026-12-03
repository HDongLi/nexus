import { describe, expect, it } from "vitest";
import {
  body,
  core,
  field,
  isNullable,
  json,
  keysOf,
  namesOf,
  requiredOf,
  type Operation,
  type Schema,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 安检三条路由的契约验收（规格 IN-01、IN-02 的契约半边、IN-04、IN-10「恰好五个叶子」、IN-15；设计 12「契约」，2026-12-03 T-0095）。
 * 只读生成的接口文档，不起数据库：三条操作的 x-auth 都是 admin；声明的失败回应只有 400、401、403、500；
 * 配置的请求体和响应里没有名字含 key、token、secret、password 的字段；InspectionConfig 恰好五个叶子、InspectionStatus 三个键。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const T = {
  status: () => op("/api/v1/inspection/status", "get"),
  config: () => op("/api/v1/inspection/config", "patch"),
  selftest: () => op("/api/v1/inspection/selftest", "post"),
} as const;
const ALL = ["status", "config", "selftest"] as const;

/** 改配置的回应里、状态里的 config：InspectionConfig。 */
const configSchema = (): Schema => field(json(T.config(), "200"), "config");
const statusSchema = (): Schema => field(json(T.status(), "200"), "status");

/** 数一数一个形状里有几个叶子（嵌套对象的属性都摊开）。 */
function leaves(schema: Schema): string[] {
  const out: string[] = [];
  for (const [name, inner] of Object.entries(schema.properties ?? {})) {
    const nested = inner.properties;
    if (nested === undefined) out.push(name);
    else for (const leaf of leaves(inner)) out.push(`${name}.${leaf}`);
  }
  return out.sort();
}

describe("三条路由的访问级别与 operationId（IN-01）", () => {
  it("三条都是 admin，都挂 cookie 鉴权", () => {
    for (const name of ALL) {
      expect(T[name]()["x-auth"], name).toBe("admin");
      expect(T[name]().security, name).toEqual([{ cookieSession: [] }]);
    }
  });

  it("operationId 三个；改配置的请求体必填，状态和自检没有请求体", () => {
    expect(ALL.map((name) => T[name]().operationId)).toEqual([
      "getInspectionStatus",
      "updateInspectionConfig",
      "runInspectionSelftest",
    ]);
    expect(T.config().requestBody?.required).toBe(true);
    expect(T.status().requestBody).toBeUndefined();
    expect(T.selftest().requestBody).toBeUndefined();
  });

  it("契约里的 operationId 全局唯一", () => {
    const ids: string[] = [];
    for (const item of Object.values(paths)) {
      for (const raw of Object.values(item as Record<string, unknown>)) {
        const operationId = (raw as { operationId?: string })?.operationId;
        if (operationId !== undefined) ids.push(operationId);
      }
    }
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("不新增错误码（IN-04）", () => {
  it("声明的失败回应只有 400、401、403、500；400 只在改配置那条上", () => {
    expect(Object.keys(T.status().responses).sort()).toEqual(["200", "401", "403", "500"]);
    expect(Object.keys(T.selftest().responses).sort()).toEqual(["200", "401", "403", "500"]);
    expect(Object.keys(T.config().responses).sort()).toEqual(["200", "400", "401", "403", "500"]);
    for (const code of ["400", "401", "403", "500"]) {
      expect(
        core(T.config().responses[code]?.content?.["application/json"]?.schema ?? {}).properties,
        code,
      ).toBeDefined();
    }
  });
});

describe("形状（IN-02、IN-10、IN-15）", () => {
  it("InspectionConfig 恰好五个叶子：闸一个、模型层四个；没有第六个", () => {
    expect(leaves(configSchema())).toEqual([
      "enabled",
      "model.enabled",
      "model.threshold",
      "model.timeoutMs",
      "model.url",
    ]);
    expect(keysOf(configSchema())).toEqual(["enabled", "model"]);
    expect(keysOf(field(configSchema(), "model"))).toEqual([
      "enabled",
      "threshold",
      "timeoutMs",
      "url",
    ]);
    expect(field(field(configSchema(), "model"), "timeoutMs")).toMatchObject({
      type: "integer",
      minimum: 100,
      maximum: 30000,
    });
    const threshold = field(field(configSchema(), "model"), "threshold");
    // 开区间（大于 0、小于 1）写不进 JSON Schema，由校验钩子管（集成 inspection-guards、单元 schemas 钉着）。
    expect(threshold.type).toBe("number");
  });

  it("InspectionStatus 三个键：config、model、recent；model 五个键", () => {
    expect(keysOf(statusSchema())).toEqual(["config", "model", "recent"]);
    const model = field(statusSchema(), "model");
    expect(keysOf(model)).toEqual([
      "alive",
      "aliveCheckedAt",
      "backend",
      "credentialSet",
      "lastUnanswered",
    ]);
    expect(field(model, "credentialSet").type).toBe("boolean");
    expect(field(model, "alive").enum).toEqual(["unknown", "up", "down"]);
    expect(field(model, "backend").type).toBe("string");
    expect(isNullable(field(model, "lastUnanswered"))).toBe(true);
    // 「没有的值是空串」：日期时间或空串的联合
    const checkedAt = field(model, "aliveCheckedAt");
    expect(checkedAt.anyOf).toBeDefined();
    expect(core(checkedAt).format).toBe("date-time");
  });

  it("最近的记录是按 kind 分支的联合，四种；自检的 samples 恰好两项", () => {
    const recent = field(statusSchema(), "recent");
    expect(recent.type).toBe("array");
    const variants = (core((recent.items ?? {}) as Schema).anyOf as Schema[] | undefined) ?? [];
    const kindOf = (schema: Schema): unknown =>
      ((field(schema, "kind").enum ?? []) as unknown[])[0];
    expect(variants.map(kindOf)).toEqual(["redaction", "flagged", "unanswered", "selftest"]);
    for (const v of variants) expect(keysOf(v)).toEqual(["at", "detail", "kind"]);
    // 恰好两项：这个生成器把元组写成 prefixItems（两项），不写 minItems/maxItems；运行时由 zod 的元组校验兜着
    const samples = field(field(json(T.selftest(), "200"), "selftest"), "samples");
    expect(samples.type).toBe("array");
    expect((samples.prefixItems as unknown[] | undefined)?.length).toBe(2);
  });

  it("改配置的请求体是严格对象：enabled、model 都可省，model 里四个键都可省；至少带一个由校验钩子管", () => {
    const request = body(T.config());
    expect(request.additionalProperties).toBe(false);
    expect(keysOf(request)).toEqual(["enabled", "model"]);
    expect(requiredOf(request)).toEqual([]);
    const model = field(request, "model");
    expect(model.additionalProperties).toBe(false);
    expect(keysOf(model)).toEqual(["enabled", "threshold", "timeoutMs", "url"]);
    expect(requiredOf(model)).toEqual([]);
  });

  it("请求体和回应里没有名字含 key、token、secret、password 的字段，也没有 mode、name、credential 这样的键（凭据不进接口）", () => {
    for (const name of ALL) {
      for (const fieldName of namesOf(T[name]())) {
        expect(
          /key|token|secret|password/i.test(fieldName),
          `${T[name]().operationId} ${fieldName}`,
        ).toBe(false);
        expect(
          /^(mode|name|credential)$/i.test(fieldName),
          `${T[name]().operationId} ${fieldName}`,
        ).toBe(false);
      }
    }
    // credentialSet 只是「配没配」的布尔，是规格点名的键
    expect(field(field(statusSchema(), "model"), "credentialSet").type).toBe("boolean");
  });
});
