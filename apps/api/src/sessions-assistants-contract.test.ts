import { describe, expect, it } from "vitest";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";
import {
  body,
  field,
  isNullable,
  json,
  keysOf,
  literal,
  requiredOf,
  type Schema,
  type Operation,
} from "./contract-shape.ts";

/**
 * 助手管理六条路由的契约验收（设计 04b「契约」，2026-12-02 T-0067）：只读生成的接口文档，不起数据库。
 * 访问级别（三键清单 user，其余 admin）、AssistantConfig 十三个键、Assistant 仍是三个键、请求体严格、
 * 路径参数是短名不是 UUID、试一下的两种回应。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const T = {
  list: () => op("/api/v1/assistants", "get"),
  configs: () => op("/api/v1/assistants/config", "get"),
  create: () => op("/api/v1/assistants", "post"),
  update: () => op("/api/v1/assistants/{assistantId}", "patch"),
  remove: () => op("/api/v1/assistants/{assistantId}", "delete"),
  probe: () => op("/api/v1/assistants/{assistantId}/probe", "post"),
} as const;

const ADMIN_ROUTES = ["configs", "create", "update", "remove", "probe"] as const;

/** 管理员清单里的一条（AssistantConfig）。 */
const configSchema = (): Schema => field(json(T.configs(), "200"), "assistants").items as Schema;

const REQUIRED_CONFIG_KEYS = [
  "id",
  "name",
  "adapter",
  "command",
  "env",
  "envNames",
  "model",
  "effort",
  "resume",
  "isDefault",
  "available",
  "createdAt",
  "updatedAt",
].sort();

const CONFIG_KEYS = [...REQUIRED_CONFIG_KEYS, "mcpServers", "skills"].sort();

const PATCHABLE_KEYS = [
  "name",
  "adapter",
  "command",
  "env",
  "envNames",
  "model",
  "effort",
  "resume",
  "isDefault",
  "skills",
  "mcpServers",
].sort();

describe("六条路由的访问级别与 operationId（设计 04b「契约」的表）", () => {
  it("三键清单是 user；其余五条都是 admin，都挂 cookie 鉴权", () => {
    expect(T.list()["x-auth"]).toBe("user");
    expect(T.list().security).toEqual([{ cookieSession: [] }]);
    for (const name of ADMIN_ROUTES) {
      expect(T[name]()["x-auth"], name).toBe("admin");
      expect(T[name]().security, name).toEqual([{ cookieSession: [] }]);
    }
  });

  it("operationId 六个；改、删、试一下的路径参数叫 assistantId、必填、不是 UUID（短名）", () => {
    expect(
      [T.list(), T.configs(), T.create(), T.update(), T.remove(), T.probe()].map(
        (o) => o.operationId,
      ),
    ).toEqual([
      "listAssistants",
      "listAssistantConfigs",
      "createAssistant",
      "updateAssistant",
      "deleteAssistant",
      "probeAssistant",
    ]);
    for (const name of ["update", "remove", "probe"] as const) {
      const params = (T[name]().parameters ?? []).filter((p) => p.in === "path");
      expect(
        params.map((p) => p.name),
        name,
      ).toEqual(["assistantId"]);
      expect(params[0]?.required, name).toBe(true);
      // 短名：没有 uuid 的格式（别处的编号都是 UUID，这里破例——设计 04b「表」）。
      expect(params[0]?.schema?.format, name).toBeUndefined();
    }
  });

  it("新建、改的请求体必填；删、试一下没有请求体", () => {
    expect(T.create().requestBody?.required).toBe(true);
    expect(T.update().requestBody?.required).toBe(true);
    expect(T.remove().requestBody).toBeUndefined();
    expect(T.probe().requestBody).toBeUndefined();
  });

  it("两个新错误码所在的回应：新建带 409、删带 409；改不带 409；管理路由都带 401、403", () => {
    expect(Object.keys(T.create().responses)).toContain("409");
    expect(Object.keys(T.remove().responses)).toContain("409");
    expect(Object.keys(T.update().responses)).not.toContain("409");
    for (const name of ADMIN_ROUTES) {
      expect(Object.keys(T[name]().responses), name).toEqual(
        expect.arrayContaining(["401", "403"]),
      );
    }
  });
});

describe("AssistantConfig 十五个键（十三必填 + 两可选槽位）；Assistant 仍是三个键（设计 04b + 1A §5.1）", () => {
  it("管理员的清单每条十五个键，既有十三个必填，skills 与 mcpServers 可选", () => {
    expect(keysOf(configSchema())).toEqual(CONFIG_KEYS);
    expect(requiredOf(configSchema()).sort()).toEqual(REQUIRED_CONFIG_KEYS);
  });

  it("新建、改的回应里 assistant 与清单里的同形（十五个键）；删回 ok: true", () => {
    expect(keysOf(field(json(T.create(), "201"), "assistant"))).toEqual(CONFIG_KEYS);
    expect(keysOf(field(json(T.update(), "200"), "assistant"))).toEqual(CONFIG_KEYS);
    const removed = json(T.remove(), "200");
    expect(keysOf(removed)).toEqual(["ok"]);
    expect(literal(field(removed, "ok"))).toBe(true);
  });

  it("各键的类型：adapter 三个值；command、envNames 字符串数组；env 字符串到字符串；model、effort 是字符串不可空", () => {
    expect(field(configSchema(), "adapter").enum).toEqual(["ndjson", "claude-code", "openhands"]);
    expect(field(configSchema(), "command").type).toBe("array");
    expect((field(configSchema(), "command").items as Schema | undefined)?.type).toBe("string");
    const env = field(configSchema(), "env");
    expect(env.type).toBe("object");
    expect((env.additionalProperties as Schema | undefined)?.type).toBe("string");
    expect(field(configSchema(), "envNames").type).toBe("array");
    expect((field(configSchema(), "envNames").items as Schema | undefined)?.type).toBe("string");
    expect(field(configSchema(), "model").type).toBe("string");
    expect(isNullable(field(configSchema(), "model"))).toBe(false);
    expect(isNullable(field(configSchema(), "effort"))).toBe(false);
    for (const key of ["resume", "isDefault", "available"]) {
      expect(field(configSchema(), key).type, key).toBe("boolean");
    }
    for (const key of ["createdAt", "updatedAt"]) {
      expect(field(configSchema(), key).type, key).toBe("string");
      expect(field(configSchema(), key).format, key).toBe("date-time");
    }
  });

  it("三键清单不变：Assistant 恰好三个键，没有配置", () => {
    const assistant = field(json(T.list(), "200"), "assistants").items as Schema;
    expect(keysOf(assistant)).toEqual(["available", "id", "name"]);
  });
});

describe("请求体是严格对象（多一个键 400）", () => {
  it("新建：十个键都可省；改：九个可改的键（没有 id，编号不可改）", () => {
    const create = body(T.create());
    expect(create.additionalProperties).toBe(false);
    expect(keysOf(create)).toEqual(["id", ...PATCHABLE_KEYS].sort());
    expect(requiredOf(create)).toEqual([]);
    const update = body(T.update());
    expect(update.additionalProperties).toBe(false);
    expect(keysOf(update)).toEqual(PATCHABLE_KEYS);
    expect(requiredOf(update)).toEqual([]);
  });

  it("请求体和回应里没有名字像路径的字段，没有 cwd、args 这类启动参数", () => {
    for (const o of [T.configs(), T.create(), T.update()]) {
      for (const name of Object.keys(body(o))) {
        expect(/root|path|dir|folder|repo/i.test(name), `${o.operationId} ${name}`).toBe(false);
      }
    }
    for (const name of ["cwd", "args", "executable"]) {
      expect(keysOf(body(T.create()))).not.toContain(name);
      expect(keysOf(body(T.update()))).not.toContain(name);
    }
  });
});

describe("试一下的回应（设计 04b 待裁点 10）", () => {
  it("200 是两种之一：ok 真带 latencyMs、reply；ok 假带 reason。两种都是严格对象", () => {
    const result = json(T.probe(), "200");
    const variants = (result.anyOf as Schema[] | undefined) ?? [];
    expect(variants).toHaveLength(2);
    const okVariant = variants.find((v) => literal(field(v, "ok")) === true);
    const failVariant = variants.find((v) => literal(field(v, "ok")) === false);
    expect(okVariant, "ok 真的那一种").toBeDefined();
    expect(failVariant, "ok 假的那一种").toBeDefined();
    expect(keysOf(okVariant!)).toEqual(["latencyMs", "ok", "reply"]);
    expect(field(okVariant!, "latencyMs").type).toBe("integer");
    expect(field(okVariant!, "reply").type).toBe("string");
    expect(keysOf(failVariant!)).toEqual(["ok", "reason"]);
    expect(field(failVariant!, "reason").type).toBe("string");
    for (const v of variants) expect(v.additionalProperties).toBe(false);
  });
});

describe("契约里的 operationId 全局唯一", () => {
  it("六条新路由的 operationId 不和别的路由撞", () => {
    const ids: string[] = [];
    for (const item of Object.values(paths)) {
      for (const raw of Object.values(item as Record<string, unknown>)) {
        const operationId = (raw as { operationId?: string })?.operationId;
        if (operationId !== undefined) ids.push(operationId);
      }
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(["probeAssistant", "listAssistantConfigs"]));
  });
});
