import { describe, expect, it } from "vitest";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 服务器模块的契约测试（规格 RL-01 到 RL-03、RL-06、RL-18 的契约验收；设计 06a「验证」的第一行）：
 * 只读生成的接口文档，不起数据库、不起进程。
 */

interface Schema {
  [key: string]: unknown;
}
interface Operation {
  operationId: string;
  description?: string;
  "x-auth"?: string;
  security?: unknown;
  parameters?: Array<{ name: string; in: string; required?: boolean; schema?: Schema }>;
  requestBody?: { required?: boolean; content: Record<string, { schema: Schema }> };
  responses: Record<string, { content?: Record<string, { schema: Schema }> }>;
}

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};
const COLLECTION = "/api/v1/servers";
const MEMBER = `${COLLECTION}/{serverId}`;
const GROUP_SERVERS = "/api/v1/groups/{groupId}/servers";

/** 规格的路由表（RL-01 的前十条）：方法、路径、访问级别、路径参数名、operationId。 */
const ROUTES: Array<[string, string, string, string | undefined, string]> = [
  ["get", COLLECTION, "user", undefined, "listServers"],
  ["post", COLLECTION, "admin", undefined, "createServer"],
  ["get", MEMBER, "user", "serverId", "getServer"],
  ["patch", MEMBER, "admin", "serverId", "updateServer"],
  ["delete", MEMBER, "admin", "serverId", "deleteServer"],
  ["get", `${MEMBER}/settings`, "admin", "serverId", "getServerSettings"],
  ["put", `${MEMBER}/settings`, "admin", "serverId", "setServerSettings"],
  ["post", `${MEMBER}/verify`, "admin", "serverId", "verifyServer"],
  ["get", GROUP_SERVERS, "admin", "groupId", "getGroupServers"],
  ["put", GROUP_SERVERS, "admin", "groupId", "setGroupServers"],
];

const op = (path: string, method: string): Operation => {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
};
/** 路由表每行是「方法、路径、…」；取操作时路径在前。 */
const operations = (): Operation[] => ROUTES.map(([method, path]) => op(path, method));

const UUID = { type: "string", format: "uuid" };
/**
 * 一个字面量成员的值：zod 4 的生成器把字面量写成只有一个取值的 enum（`{ enum: [""] }`），不是 const。
 */
function literal(schema: Schema): unknown {
  if (schema.const !== undefined) return schema.const;
  const choices = schema.enum as unknown[] | undefined;
  return choices !== undefined && choices.length === 1 ? choices[0] : undefined;
}
/** 可空：生成器有两种写法——type 里带 "null"，或者 anyOf 里有一个 type 是 null 的成员。 */
function isNullable(schema: Schema): boolean {
  const types = schema.type as unknown;
  if (Array.isArray(types) && types.includes("null")) return true;
  return ((schema.anyOf as Schema[] | undefined) ?? []).some((member) => member.type === "null");
}
/**
 * 去掉 JSON Schema 的包装：zod 的 union 写成 anyOf，里面只有一个「真」成员时就是它（另一个是 null 或空串）。
 * nullable 写成 type 数组的原样返回，属性就在它自己身上。
 */
function core(schema: Schema): Schema {
  const anyOf = schema.anyOf as Schema[] | undefined;
  if (anyOf === undefined) return schema;
  const real = anyOf.filter((member) => member.type !== "null" && literal(member) !== "");
  return real.length === 1 && real[0] !== undefined ? core(real[0]) : schema;
}
const properties = (schema: Schema): Record<string, Schema> =>
  (schema.properties as Record<string, Schema>) ?? {};
/** 一个字段在契约里的名字列表：属性名、数组元素的、嵌套对象的。 */
function fieldNames(schema: unknown, out: string[] = []): string[] {
  if (typeof schema !== "object" || schema === null) return out;
  const record = schema as {
    properties?: Record<string, unknown>;
    items?: unknown;
    anyOf?: unknown[];
  };
  for (const [name, inner] of Object.entries(record.properties ?? {})) {
    out.push(name);
    fieldNames(inner, out);
  }
  fieldNames(record.items, out);
  for (const member of record.anyOf ?? []) fieldNames(member, out);
  return out;
}
const field = (schema: Schema, name: string): Schema => {
  const inner = properties(schema)[name];
  if (inner === undefined) throw new Error(`契约里没有字段 ${name}`);
  return inner;
};
const body = (o: Operation): Schema =>
  core(o.requestBody?.content["application/json"]?.schema ?? {});
const json = (o: Operation, status: string): Schema =>
  core(o.responses[status]?.content?.["application/json"]?.schema ?? {});
const keysOf = (schema: Schema): string[] => Object.keys(properties(schema)).sort();
const requiredOf = (schema: Schema): string[] => (schema.required as string[] | undefined) ?? [];
const pathParams = (o: Operation) =>
  (o.parameters ?? []).filter((parameter) => parameter.in === "path");

describe("十条路由（规格 RL-01）", () => {
  it("恰好十条，x-auth 与规格的表一致，operationId 逐字相同，都带 cookie 鉴权", () => {
    expect(
      ROUTES.map(([method, path]) => [
        method,
        path,
        op(path, method)["x-auth"],
        op(path, method).operationId,
      ]),
    ).toEqual(
      ROUTES.map(([method, path, level, _param, operationId]) => [
        method,
        path,
        level,
        operationId,
      ]),
    );
    for (const o of operations())
      expect(o.security, o.operationId).toEqual([{ cookieSession: [] }]);
    expect(doc.tags).toContainEqual({ name: "servers" });
  });

  it("路径参数名都是编号：serverId、groupId，必填，是 UUID；清单、登记、读组、写组之外没有别的参数", () => {
    for (const [method, path, _level, param] of ROUTES) {
      const params = pathParams(op(path, method));
      if (param === undefined) {
        expect(params, `${method} ${path}`).toEqual([]);
        continue;
      }
      expect(params, `${method} ${path}`).toEqual([
        { schema: UUID, required: true, name: param, in: "path" },
      ]);
    }
  });

  it("每条路由声明的状态码和设计 06a 的契约表一致（401、403、500 是平台统一的）", () => {
    const expected: Record<string, string[]> = {
      listServers: ["200", "401", "500"],
      createServer: ["201", "400", "401", "403", "409", "500"],
      getServer: ["200", "401", "404", "500"],
      updateServer: ["200", "400", "401", "403", "404", "409", "500"],
      deleteServer: ["200", "401", "403", "404", "409", "500"],
      getServerSettings: ["200", "401", "403", "404", "500"],
      setServerSettings: ["200", "400", "401", "403", "404", "500"],
      verifyServer: ["200", "401", "403", "404", "409", "500"],
      getGroupServers: ["200", "401", "403", "404", "500"],
      setGroupServers: ["200", "400", "401", "403", "404", "500"],
    };
    for (const o of operations())
      expect(Object.keys(o.responses).sort(), o.operationId).toEqual(expected[o.operationId]);
  });

  it("十个旧路径都不在契约里（规格 RL-03）", () => {
    const all = Object.keys(paths);
    for (const path of all) {
      expect(path.startsWith("/api/platform/"), path).toBe(false);
      // 只认旧的那三条按工程名走的路径：发布模块的 /api/v1/releases、/api/v1/bindings/{bindingId}/releases 是规格路由表里的新路径
      // （2026-11-30，T-0052 接线时实弹：原来的 /\/release/ 把它们也拦了）。
      expect(
        /^\/api\/projects\/[^/]+\/(release|release-auto|migrations\/pending)$/.test(path),
        path,
      ).toBe(false);
    }
  });
});

describe("Server 恰好十个键（规格「路由与总则」；2026-11-30 勘误后）", () => {
  const KEYS = [
    "id",
    "name",
    "baseUrl",
    "avatar",
    "note",
    "reachability",
    "reachabilityCheckedAt",
    "lastReachableAt",
    "createdAt",
    "updatedAt",
  ].sort();

  it("清单、登记、读、改回的都是同一个 Server：严格对象、十个键全必填、没有嵌套多出来的名字", () => {
    const shapes: Array<[string, Schema]> = [
      ["清单", field(json(op(COLLECTION, "get"), "200"), "servers").items as Schema],
      ["登记", field(json(op(COLLECTION, "post"), "201"), "server")],
      ["读", field(json(op(MEMBER, "get"), "200"), "server")],
      ["改", field(json(op(MEMBER, "patch"), "200"), "server")],
    ];
    for (const [label, server] of shapes) {
      expect(server.additionalProperties, label).toBe(false);
      expect(keysOf(server), label).toEqual(KEYS);
      expect(requiredOf(server).sort(), label).toEqual(KEYS);
      expect(fieldNames(server).sort(), label).toEqual(KEYS);
    }
  });

  it("验活三者之一；两个「没有就是空」的时刻是带时区的串或空串，不是 null；其余都是必有的串", () => {
    const server = field(json(op(MEMBER, "get"), "200"), "server");
    expect(field(server, "reachability").enum).toEqual(["ok", "unreachable", "unknown"]);
    expect(field(server, "id")).toMatchObject(UUID);
    for (const name of ["name", "baseUrl", "avatar", "note"]) {
      expect(field(server, name).type, name).toBe("string");
    }
    for (const name of ["createdAt", "updatedAt"]) {
      expect(field(server, name), name).toMatchObject({ type: "string", format: "date-time" });
    }
    for (const name of ["reachabilityCheckedAt", "lastReachableAt"]) {
      const raw = field(server, name);
      const members = (raw.anyOf as Schema[] | undefined) ?? [raw];
      expect(
        members.some((member) => member.format === "date-time"),
        name,
      ).toBe(true);
      expect(
        members.some((member) => literal(member) === ""),
        name,
      ).toBe(true);
      expect(
        members.some((member) => member.type === "null"),
        `${name} 不用 null`,
      ).toBe(false);
    }
  });
});

describe("连接设置与验证连接", () => {
  it("ServerSettings 恰好两个键：connection 可空、恰好用户、主机、端口三样（严格对象）；appRoot 是必有的串", () => {
    for (const [path, method, status] of [
      [`${MEMBER}/settings`, "get", "200"],
      [`${MEMBER}/settings`, "put", "200"],
    ] as const) {
      const settings = field(json(op(path, method), status), "settings");
      expect(settings.additionalProperties, method).toBe(false);
      expect(keysOf(settings), method).toEqual(["appRoot", "connection"]);
      expect(requiredOf(settings).sort(), method).toEqual(["appRoot", "connection"]);
      const connection = field(settings, "connection");
      expect(isNullable(connection), method).toBe(true);
      const inner = core(connection);
      expect(inner.additionalProperties, method).toBe(false);
      expect(keysOf(inner), method).toEqual(["host", "port", "user"]);
      expect(requiredOf(inner).sort(), method).toEqual(["host", "port", "user"]);
      expect(field(inner, "port")).toMatchObject({ type: "integer", minimum: 1, maximum: 65535 });
      expect(field(inner, "user").pattern, "登录名的式子写进契约").toBe(
        "^[A-Za-z_][A-Za-z0-9_.-]*$",
      );
      // 描述和服务器模块的规则是同一句话（2026-11-30 审查 D-03：放开点号之后三处同步）。
      expect(field(inner, "user").description).toBe(
        "登录名是 1 到 64 个字符，只许字母、数字、下划线、点、连字符，首字符是字母或下划线",
      );
      expect(field(settings, "appRoot").type, method).toBe("string");
    }
  });

  it("验证连接的成功体是二选一的严格对象：ok 真时恰有 latencyMs（不小于 0 的整数），假时恰有 reason", () => {
    const result = json(op(`${MEMBER}/verify`, "post"), "200");
    const members = result.anyOf as Schema[];
    expect(members).toHaveLength(2);
    const okMember = members.find((member) => literal(field(member, "ok")) === true);
    const failedMember = members.find((member) => literal(field(member, "ok")) === false);
    expect(okMember).toBeDefined();
    expect(failedMember).toBeDefined();
    expect(okMember && keysOf(okMember)).toEqual(["latencyMs", "ok"]);
    expect(okMember && requiredOf(okMember).sort()).toEqual(["latencyMs", "ok"]);
    expect(okMember && field(okMember, "latencyMs")).toMatchObject({ type: "integer", minimum: 0 });
    expect(failedMember && keysOf(failedMember)).toEqual(["ok", "reason"]);
    expect(failedMember && failedMember.additionalProperties).toBe(false);
    expect(failedMember && field(failedMember, "reason").type).toBe("string");
  });
});

describe("请求体都是严格对象（规格 RL-02、RL-16、RL-17、RL-18）", () => {
  it("登记：name 必填，入口地址、头像字、备注可省；改：四样都可省、说明里写了至少带一个", () => {
    const create = op(COLLECTION, "post");
    expect(create.requestBody?.required).toBe(true);
    expect(body(create).additionalProperties).toBe(false);
    expect(keysOf(body(create))).toEqual(["avatar", "baseUrl", "name", "note"]);
    expect(requiredOf(body(create))).toEqual(["name"]);

    const update = op(MEMBER, "patch");
    expect(update.requestBody?.required).toBe(true);
    expect(body(update).additionalProperties).toBe(false);
    expect(keysOf(body(update))).toEqual(["avatar", "baseUrl", "name", "note"]);
    expect(requiredOf(body(update))).toEqual([]);
    expect(update.description).toContain("至少带一个");
  });

  it("设置：两个键都必须带；认领：serverIds 是编号的数组；其余五条没有请求体", () => {
    const setSettings = op(`${MEMBER}/settings`, "put");
    expect(setSettings.requestBody?.required).toBe(true);
    expect(keysOf(body(setSettings))).toEqual(["appRoot", "connection"]);
    expect(requiredOf(body(setSettings)).sort()).toEqual(["appRoot", "connection"]);
    const setGroup = op(GROUP_SERVERS, "put");
    expect(keysOf(body(setGroup))).toEqual(["serverIds"]);
    expect(field(body(setGroup), "serverIds")).toMatchObject({ type: "array" });
    expect(field(body(setGroup), "serverIds").items as Schema).toMatchObject(UUID);
    for (const [path, method] of [
      [COLLECTION, "get"],
      [MEMBER, "get"],
      [MEMBER, "delete"],
      [`${MEMBER}/settings`, "get"],
      [`${MEMBER}/verify`, "post"],
      [GROUP_SERVERS, "get"],
    ] as const) {
      expect(op(path, method).requestBody, `${method} ${path}`).toBeUndefined();
    }
  });

  it("没有请求体含 servers 数组的路由，也没有对清单的整表回写（规格 RL-18）", () => {
    for (const item of Object.values(paths)) {
      for (const raw of Object.values(item)) {
        const operation = raw as Operation;
        const content = operation.requestBody?.content ?? {};
        for (const media of Object.values(content)) {
          const names = fieldNames(media.schema);
          expect(names, `${operation.operationId} 请求体里有 servers`).not.toContain("servers");
        }
      }
    }
    expect((paths[COLLECTION] as Record<string, unknown> | undefined)?.put).toBeUndefined();
  });
});

describe("契约里不出秘密、连接档案只在管理员的路由上（规格 RL-02、RL-06 的契约验收）", () => {
  const SECRET_LIKE = /password|secret|key|token/i;

  it("十条路由的请求体和全部回应里，没有名字像秘密的字段（不分大小写）", () => {
    for (const o of operations()) {
      for (const media of Object.values(o.requestBody?.content ?? {})) {
        expect(
          fieldNames(media.schema).filter((name) => SECRET_LIKE.test(name)),
          `${o.operationId} 请求体`,
        ).toEqual([]);
      }
      for (const [status, response] of Object.entries(o.responses)) {
        for (const media of Object.values(response.content ?? {})) {
          expect(
            fieldNames(media.schema).filter((name) => SECRET_LIKE.test(name)),
            `${o.operationId} ${status}`,
          ).toEqual([]);
        }
      }
    }
  });

  it("connection、appRoot 两个键只出现在 admin 的操作里；两条 user 的回应里没有它们", () => {
    for (const o of operations()) {
      const names = [
        ...Object.values(o.requestBody?.content ?? {}).flatMap((media) => fieldNames(media.schema)),
        ...Object.values(o.responses).flatMap((response) =>
          Object.values(response.content ?? {}).flatMap((media) => fieldNames(media.schema)),
        ),
      ];
      // 连接档案和应用根目录只在设置那两条（都是 admin）上出现，别的操作（包括管理员的）都没有。
      const settingsRoute =
        o.operationId === "getServerSettings" || o.operationId === "setServerSettings";
      const hasProfile = names.includes("connection") || names.includes("appRoot");
      expect(hasProfile, o.operationId).toBe(settingsRoute);
      if (settingsRoute) expect(o["x-auth"], o.operationId).toBe("admin");
    }
  });
});
