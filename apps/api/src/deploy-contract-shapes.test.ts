import { describe, expect, it } from "vitest";
import {
  body,
  core,
  field,
  fieldNames,
  isNullable,
  json,
  keysOf,
  literal,
  type Operation,
  requiredOf,
  type Schema,
  UUID,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 发布模块的契约测试，形状那一半（规格「路由与总则」的几样形状、RL-02；设计 06b「契约」）：
 * Binding 十六个键、Release 十五个键、ReleaseDetail 加七步、Preflight 七个键、请求体都是严格对象。
 * 路由那一半在 deploy-contract.test.ts。
 */

const paths = buildOpenApiDocument(contractSources(), API_INFO).paths ?? {};
const COLLECTION = "/api/v1/bindings";
const MEMBER = `${COLLECTION}/{bindingId}`;
const RELEASES = "/api/v1/releases";
const op = (path: string, method: string): Operation => {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
};
/** 某条回应里的那一个对象，并钉住它是严格对象。 */
const strict = (path: string, method: string, status: string, name: string): Schema => {
  const schema = field(json(op(path, method), status), name);
  expect(schema.additionalProperties, `${method} ${path} ${name}`).toBe(false);
  return schema;
};
/** 「没有就是空串」的字段：成员里有一个空串字面量，且不用 null。 */
function emptyOr(label: string, schema: Schema, check: (member: Schema) => void): void {
  const members = (schema.anyOf as Schema[] | undefined) ?? [schema];
  expect(
    members.some((member) => literal(member) === ""),
    label,
  ).toBe(true);
  expect(
    members.some((member) => member.type === "null"),
    `${label} 不用 null`,
  ).toBe(false);
  for (const member of members.filter((item) => literal(item) !== "")) check(member);
}

describe("Binding 恰好十六个键", () => {
  const KEYS = [
    "ahead",
    "autoRelease",
    "createdAt",
    "deployedAt",
    "deployedCommit",
    "deployedVersion",
    "enabled",
    "health",
    "healthCheckedAt",
    "id",
    "lastHealthyAt",
    "lastReleaseId",
    "projectId",
    "runningVersion",
    "serverId",
    "updatedAt",
  ];

  it("清单、建、改开关、停用、恢复回的都是同一个 Binding：严格对象、十六个键全必填、没有嵌套多出来的名字", () => {
    const shapes: Array<[string, Schema]> = [
      ["清单", field(json(op(COLLECTION, "get"), "200"), "bindings").items as Schema],
      ["建", strict(COLLECTION, "post", "201", "binding")],
      ["已绑过", strict(COLLECTION, "post", "200", "binding")],
      ["改开关", strict(MEMBER, "patch", "200", "binding")],
      ["停用", strict(`${MEMBER}/disable`, "post", "200", "binding")],
      ["恢复", strict(`${MEMBER}/enable`, "post", "200", "binding")],
    ];
    for (const [label, binding] of shapes) {
      expect(binding.additionalProperties, label).toBe(false);
      expect(keysOf(binding), label).toEqual(KEYS);
      expect(requiredOf(binding).sort(), label).toEqual(KEYS);
      expect(fieldNames(binding).sort(), label).toEqual(KEYS);
    }
  });

  it("健康七值的次序照规格；编号是 UUID、提交号是四十位十六进制；「没有就是空串」的五个都不用 null", () => {
    const binding = strict(MEMBER, "patch", "200", "binding");
    expect(field(binding, "health").enum).toEqual([
      "not_deployed",
      "disabled",
      "unreachable",
      "stopped",
      "unhealthy",
      "healthy",
      "unknown",
    ]);
    for (const name of ["id", "projectId", "serverId"]) {
      expect(field(binding, name), name).toMatchObject(UUID);
    }
    for (const name of ["createdAt", "updatedAt"]) {
      expect(field(binding, name), name).toMatchObject({ type: "string", format: "date-time" });
    }
    for (const name of ["deployedAt", "healthCheckedAt", "lastHealthyAt"]) {
      emptyOr(name, field(binding, name), (member) =>
        expect(member, name).toMatchObject({ format: "date-time" }),
      );
    }
    emptyOr("lastReleaseId", field(binding, "lastReleaseId"), (member) =>
      expect(member, "lastReleaseId").toMatchObject(UUID),
    );
    emptyOr("deployedCommit", field(binding, "deployedCommit"), (member) =>
      expect(member.pattern, "deployedCommit").toBe("^[0-9a-f]{40}$"),
    );
    expect(field(binding, "runningVersion").type).toBe("string");
    // 发成那一刻的自报版本：2026-11-30 真机实弹后加的第十六个键（规格 RL-31 勘误），也是纯字符串、空串是没自报。
    expect(field(binding, "deployedVersion").type).toBe("string");
  });
});

describe("Release 十五个键、ReleaseDetail 加七步", () => {
  const KEYS = [
    "bindingId",
    "commit",
    "createdById",
    // 2026-12-01 加的第十五个（规格 RL-45 勘误）：失败收场是哪一种，不是失败的记录和老记录是空串。
    "failureKind",
    "finishedAt",
    "id",
    "projectId",
    "reason",
    "serverId",
    "serverName",
    "startedAt",
    "status",
    "step",
    "switchedBack",
    "trigger",
  ];

  it("发起、回退、清单的每一项回的是同一个 Release：严格对象、十五个键全必填；createdById 是编号或 null", () => {
    const shapes: Array<[string, Schema]> = [
      ["发起", strict(`${MEMBER}/releases`, "post", "202", "release")],
      ["回退", strict(`${MEMBER}/rollback`, "post", "202", "release")],
      ["清单", field(json(op(RELEASES, "get"), "200"), "releases").items as Schema],
    ];
    for (const [label, release] of shapes) {
      expect(release.additionalProperties, label).toBe(false);
      expect(keysOf(release), label).toEqual(KEYS);
      expect(requiredOf(release).sort(), label).toEqual(KEYS);
      expect(fieldNames(release).sort(), label).toEqual(KEYS);
      expect(isNullable(field(release, "createdById")), label).toBe(true);
      // 可空在契约里写成 type 数组（string 加 null），所以只对它的式子。
      expect(field(release, "createdById"), label).toMatchObject({ format: "uuid" });
      expect(field(release, "trigger").enum, label).toEqual(["person", "auto", "rollback"]);
      expect(field(release, "status").enum, label).toEqual([
        "running",
        "succeeded",
        "failed",
        "interrupted",
      ]);
      expect(field(release, "step").enum, label).toEqual([
        "fetch",
        "build",
        "migrate",
        "switch",
        "restart",
        "health",
        "cleanup",
      ]);
      emptyOr(`${label} finishedAt`, field(release, "finishedAt"), (member) =>
        expect(member).toMatchObject({ format: "date-time" }),
      );
      emptyOr(`${label} bindingId`, field(release, "bindingId"), (member) =>
        expect(member).toMatchObject(UUID),
      );
      // 失败收场的四种加空串（次序照规格 RL-45 的勘误），是一个枚举，不用 null。
      expect(field(release, "failureKind").enum, label).toEqual([
        "",
        "untouched",
        "switched_back",
        "not_switched_back",
        "unconfirmed",
      ]);
    }
  });

  it("读一条是 ReleaseDetail：多一个 steps，恰是七项；每项严格对象五个键，结局五种、起止时刻是时刻或空串", () => {
    const detail = strict(`${RELEASES}/{releaseId}`, "get", "200", "release");
    expect(keysOf(detail)).toEqual([...KEYS, "steps"].sort());
    expect(requiredOf(detail).sort()).toEqual([...KEYS, "steps"].sort());
    const steps = field(detail, "steps");
    expect(steps.type).toBe("array");
    const step = steps.items as Schema;
    expect(step.additionalProperties).toBe(false);
    expect(keysOf(step)).toEqual(["finishedAt", "name", "reason", "startedAt", "status"]);
    expect(requiredOf(step).sort()).toEqual([
      "finishedAt",
      "name",
      "reason",
      "startedAt",
      "status",
    ]);
    expect(field(step, "name").enum).toEqual(field(detail, "step").enum);
    expect(field(step, "status").enum).toEqual([
      "pending",
      "running",
      "passed",
      "failed",
      "skipped",
    ]);
    for (const name of ["startedAt", "finishedAt"]) {
      emptyOr(name, field(step, name), (member) =>
        expect(member, name).toMatchObject({ format: "date-time" }),
      );
    }
  });

  it("清单回应是三个键（releases、nextCursor、hasMore）；nextCursor 没有更多是空串", () => {
    const page = json(op(RELEASES, "get"), "200");
    expect(page.additionalProperties).toBe(false);
    expect(keysOf(page)).toEqual(["hasMore", "nextCursor", "releases"]);
    expect(requiredOf(page).sort()).toEqual(["hasMore", "nextCursor", "releases"]);
    emptyOr("nextCursor", field(page, "nextCursor"), (member) =>
      expect(member).toMatchObject(UUID),
    );
    expect(field(page, "hasMore").type).toBe("boolean");
  });
});

describe("Preflight 七个键、日志一页", () => {
  it("预检恰好七个键：deployable 是布尔，reasons 是八种码的数组（次序照规格），pendingMigrations 可空", () => {
    const preflight = strict(`${MEMBER}/releases/preflight`, "get", "200", "preflight");
    expect(keysOf(preflight)).toEqual([
      "commit",
      "committedAt",
      "deployable",
      "fromCommit",
      "pendingMigrations",
      "reasons",
      "subject",
    ]);
    expect(requiredOf(preflight).sort()).toEqual(keysOf(preflight));
    expect(field(preflight, "deployable").type).toBe("boolean");
    const reasons = core(field(preflight, "reasons")).items as Schema;
    expect(reasons.enum).toEqual([
      "binding_disabled",
      "release_in_flight",
      "unconfigured",
      "declaration_missing",
      "declaration_invalid",
      "nothing_to_rollback",
      "server_unreachable",
      // 2026-12-03（T-0089，数据工单规格 DJ-58、发布规格 RL-35 的勘误）：在途的数据工单也是一条预检原因，七种成八种。
      "data_job_in_flight",
    ]);
    expect(isNullable(field(preflight, "pendingMigrations"))).toBe(true);
    expect(
      (field(preflight, "pendingMigrations").type as unknown as string[]).includes("array"),
    ).toBe(true);
    for (const name of ["commit", "fromCommit", "committedAt"]) {
      emptyOr(name, field(preflight, name), () => undefined);
    }
    expect(field(preflight, "subject").type).toBe("string");
  });

  it("日志一页是三个键：lines 每行严格对象（seq 从 1 起、at 是时刻、text），nextAfter 是不小于 0 的整数，hasMore 是布尔", () => {
    const page = json(op(`${RELEASES}/{releaseId}/log`, "get"), "200");
    expect(page.additionalProperties).toBe(false);
    expect(keysOf(page)).toEqual(["hasMore", "lines", "nextAfter"]);
    expect(field(page, "nextAfter")).toMatchObject({ type: "integer", minimum: 0 });
    expect(field(page, "hasMore").type).toBe("boolean");
    const line = field(page, "lines").items as Schema;
    expect(line.additionalProperties).toBe(false);
    expect(keysOf(line)).toEqual(["at", "seq", "text"]);
    expect(field(line, "at")).toMatchObject({ format: "date-time" });
    expect(field(line, "seq")).toMatchObject({ type: "integer", minimum: 1 });
    expect(field(line, "text").type).toBe("string");
  });
});

describe("请求体都是严格对象（规格 RL-02）", () => {
  it("建：projectId、serverId 都必填；改开关：只有 autoRelease、布尔、必填；其余十条没有请求体", () => {
    const create = op(COLLECTION, "post");
    expect(create.requestBody?.required).toBe(true);
    expect(body(create).additionalProperties).toBe(false);
    expect(keysOf(body(create))).toEqual(["projectId", "serverId"]);
    expect(requiredOf(body(create)).sort()).toEqual(["projectId", "serverId"]);
    expect(field(body(create), "projectId")).toMatchObject(UUID);

    const update = op(MEMBER, "patch");
    expect(update.requestBody?.required).toBe(true);
    expect(body(update).additionalProperties).toBe(false);
    expect(keysOf(body(update))).toEqual(["autoRelease"]);
    expect(field(body(update), "autoRelease").type).toBe("boolean");

    for (const [path, method] of [
      [COLLECTION, "get"],
      [`${MEMBER}/disable`, "post"],
      [`${MEMBER}/enable`, "post"],
      [MEMBER, "delete"],
      [`${MEMBER}/releases/preflight`, "get"],
      [`${MEMBER}/releases`, "post"],
      [`${MEMBER}/rollback`, "post"],
      [RELEASES, "get"],
      [`${RELEASES}/{releaseId}`, "get"],
      [`${RELEASES}/{releaseId}/log`, "get"],
    ] as const) {
      expect(op(path, method).requestBody, `${method} ${path}`).toBeUndefined();
    }
  });

  it("移除的成功体恰是 ok 真", () => {
    const ok = json(op(MEMBER, "delete"), "200");
    expect(ok.additionalProperties).toBe(false);
    expect(keysOf(ok)).toEqual(["ok"]);
    expect(literal(field(ok, "ok"))).toBe(true);
  });
});
