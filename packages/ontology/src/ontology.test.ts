/**
 * @nexus/ontology 表驱动全分支单元测试（2026-12-12 T-0133，设计 §2.1）。
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ONTOLOGY_LIFECYCLE_STATES,
  ONTOLOGY_LIFECYCLE_STATE_LABELS,
  ONTOLOGY_OBJECT_ID_MAX_LENGTH,
  ONTOLOGY_OBJECT_TYPES,
  ONTOLOGY_OBJECT_TYPE_LABELS,
  ONTOLOGY_RELATIONS,
  ONTOLOGY_RELATION_LABELS,
  ONTOLOGY_TOOL_MUTABILITIES,
  ONTOLOGY_TOOL_MUTABILITY_LABELS,
  ONTOLOGY_URI_PREFIX,
  formatOntologyUri,
  isOntologyLifecycleState,
  isOntologyObjectType,
  isOntologyRelation,
  isOntologyToolMutability,
  isOntologyUri,
  ontologyLifecycleStateSchema,
  ontologyObjectTypeSchema,
  ontologyRelationSchema,
  ontologyToolMutabilitySchema,
  ontologyUriSchema,
  parseOntologyUri,
  tryFormatOntologyUri,
  type OntologyObjectType,
} from "./index.ts";

describe("客观事实枚举、中文标签与 Zod Schema 完整性", () => {
  it("覆盖全部 10 类客观实体延续体类型及标签与 Schema", () => {
    expect(ONTOLOGY_OBJECT_TYPES).toEqual([
      "project",
      "host",
      "release",
      "feedback",
      "sandbox",
      "ai_route",
      "mcp_server",
      "skill",
      "agent_role",
      "external",
    ]);
    expect(Object.isFrozen(ONTOLOGY_OBJECT_TYPE_LABELS)).toBe(true);
    expect(Object.keys(ONTOLOGY_OBJECT_TYPE_LABELS)).toEqual([...ONTOLOGY_OBJECT_TYPES]);

    for (const objectType of ONTOLOGY_OBJECT_TYPES) {
      expect(ONTOLOGY_OBJECT_TYPE_LABELS[objectType].trim().length).toBeGreaterThan(0);
      expect(isOntologyObjectType(objectType)).toBe(true);
      expect(ontologyObjectTypeSchema.parse(objectType)).toBe(objectType);
    }

    for (const invalid of ["", "Project", "server", "user", "__proto__", "toString", null, 42]) {
      expect(isOntologyObjectType(invalid)).toBe(false);
      expect(ontologyObjectTypeSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("覆盖全部 6 类 O2O 客观关系谓词及标签与 Schema", () => {
    expect(ONTOLOGY_RELATIONS).toEqual([
      "deployed_on",
      "bound_to",
      "governed_by",
      "exposes_tool",
      "routes_via",
      "collaborates_with",
    ]);
    expect(Object.isFrozen(ONTOLOGY_RELATION_LABELS)).toBe(true);
    expect(Object.keys(ONTOLOGY_RELATION_LABELS)).toEqual([...ONTOLOGY_RELATIONS]);

    for (const relation of ONTOLOGY_RELATIONS) {
      expect(ONTOLOGY_RELATION_LABELS[relation].trim().length).toBeGreaterThan(0);
      expect(isOntologyRelation(relation)).toBe(true);
      expect(ontologyRelationSchema.parse(relation)).toBe(relation);
    }

    for (const invalid of ["", "supervises", "collaborates", "owns", "constructor", undefined]) {
      expect(isOntologyRelation(invalid)).toBe(false);
      expect(ontologyRelationSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("覆盖延续体生命周期状态 active | retired 及标签与 Schema", () => {
    expect(ONTOLOGY_LIFECYCLE_STATES).toEqual(["active", "retired"]);
    expect(Object.isFrozen(ONTOLOGY_LIFECYCLE_STATE_LABELS)).toBe(true);
    expect(Object.keys(ONTOLOGY_LIFECYCLE_STATE_LABELS)).toEqual([...ONTOLOGY_LIFECYCLE_STATES]);

    for (const state of ONTOLOGY_LIFECYCLE_STATES) {
      expect(ONTOLOGY_LIFECYCLE_STATE_LABELS[state].trim().length).toBeGreaterThan(0);
      expect(isOntologyLifecycleState(state)).toBe(true);
      expect(ontologyLifecycleStateSchema.parse(state)).toBe(state);
    }

    for (const invalid of ["", "deleted", "pending", "archived", false]) {
      expect(isOntologyLifecycleState(invalid)).toBe(false);
      expect(ontologyLifecycleStateSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("覆盖 3 级工具客观物理可变性枚举及中文标签与 Schema", () => {
    expect(ONTOLOGY_TOOL_MUTABILITIES).toEqual(["read_only", "reversible_write", "critical_write"]);
    expect(ONTOLOGY_TOOL_MUTABILITY_LABELS).toEqual({
      read_only: "只读查询",
      reversible_write: "可逆写入",
      critical_write: "高危关键写",
    });
    expect(Object.isFrozen(ONTOLOGY_TOOL_MUTABILITY_LABELS)).toBe(true);

    for (const mutability of ONTOLOGY_TOOL_MUTABILITIES) {
      expect(isOntologyToolMutability(mutability)).toBe(true);
      expect(ontologyToolMutabilitySchema.parse(mutability)).toBe(mutability);
    }

    for (const invalid of ["", "write", "readonly", "mutable", "immutable", "unknown_level", {}]) {
      expect(isOntologyToolMutability(invalid)).toBe(false);
      expect(ontologyToolMutabilitySchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("导出的全部 Zod Schema 均兼容 JSON Schema / OpenAPI 3.1 转换", () => {
    expect(z.toJSONSchema(ontologyObjectTypeSchema)).toMatchObject({
      enum: [...ONTOLOGY_OBJECT_TYPES],
    });
    expect(z.toJSONSchema(ontologyRelationSchema)).toMatchObject({
      enum: [...ONTOLOGY_RELATIONS],
    });
    expect(z.toJSONSchema(ontologyLifecycleStateSchema)).toMatchObject({
      enum: [...ONTOLOGY_LIFECYCLE_STATES],
    });
    expect(z.toJSONSchema(ontologyToolMutabilitySchema)).toMatchObject({
      enum: [...ONTOLOGY_TOOL_MUTABILITIES],
    });
    expect(z.toJSONSchema(ontologyUriSchema)).toMatchObject({ type: "string" });
  });
});

describe("规范实体 URI（nx://<objectType>/<objectId>）表驱动往返与边界拦截", () => {
  const maxId = "x".repeat(ONTOLOGY_OBJECT_ID_MAX_LENGTH);
  const validCases: ReadonlyArray<readonly [string, OntologyObjectType, string, string]> = [
    [
      "工程 UUID",
      "project",
      "11111111-2222-4333-8444-555555555555",
      "nx://project/11111111-2222-4333-8444-555555555555",
    ],
    ["主机节点标识", "host", "srv-edge-01", "nx://host/srv-edge-01"],
    ["发布单标识", "release", "rel_20261212_001", "nx://release/rel_20261212_001"],
    ["意见反馈标识", "feedback", "fb-9001", "nx://feedback/fb-9001"],
    ["沙盒会话标识", "sandbox", "sbx-7f8a9b", "nx://sandbox/sbx-7f8a9b"],
    ["含冒号的 AI 路由复合标识", "ai_route", "local:text", "nx://ai_route/local:text"],
    ["MCP 服务器标识", "mcp_server", "mcp-ledger-sync", "nx://mcp_server/mcp-ledger-sync"],
    ["技能标识", "skill", "skill-code-audit", "nx://skill/skill-code-audit"],
    [
      "含 func: 前缀冒号的智能体岗位标识",
      "agent_role",
      "func:22222222-3333-4444-8555-666666666666",
      "nx://agent_role/func:22222222-3333-4444-8555-666666666666",
    ],
    ["含冒号的外部系统单据标识", "external", "sap:ORD-01", "nx://external/sap:ORD-01"],
    [
      "含多级子斜杠与冒号的复合标识（按首个 / 切分）",
      "external",
      "provider:gateway/region-north/v2:chat",
      "nx://external/provider:gateway/region-north/v2:chat",
    ],
    ["单字符最短合法标识（长度 = 1）", "project", "p", "nx://project/p"],
    ["精确 160 字符上界合法标识", "external", maxId, `nx://external/${maxId}`],
  ];

  it.each(validCases)("合法往返：%s (%s)", (_label, objectType, objectId, expectedUri) => {
    expect(ONTOLOGY_URI_PREFIX).toBe("nx://");
    expect(formatOntologyUri(objectType, objectId)).toBe(expectedUri);
    expect(tryFormatOntologyUri(objectType, objectId)).toBe(expectedUri);
    expect(isOntologyUri(expectedUri)).toBe(true);
    expect(ontologyUriSchema.parse(expectedUri)).toBe(expectedUri);
    expect(parseOntologyUri(expectedUri)).toEqual({
      ok: true,
      uri: expectedUri,
      objectType,
      objectId,
    });
  });

  const invalidUriCases: ReadonlyArray<readonly [string, string]> = [
    ["空字符串", ""],
    ["缺少 nx:// 协议头", "project/p-1"],
    ["错误协议头 http://", "http://project/p-1"],
    ["大写协议头 NX://", "NX://project/p-1"],
    ["单斜杠协议头 nx:/", "nx:/project/p-1"],
    ["前缀前存在前导空格", " nx://project/p-1"],
    ["仅有协议头 nx://", "nx://"],
    ["缺少类型与标识分隔斜杠", "nx://project"],
    ["实体类型为空（nx:///id）", "nx:///p-1"],
    ["未知实体类型", "nx://unknown_entity/p-1"],
    ["原型链属性名 __proto__ 伪装类型", "nx://__proto__/p-1"],
    ["原型链属性名 constructor 伪装类型", "nx://constructor/p-1"],
    ["实体标识为空串（末尾仅斜杠）", "nx://project/"],
    ["实体标识全为空格", "nx://project/   "],
    ["实体标识含前导空格", "nx://project/ p-1"],
    ["实体标识含尾随空格", "nx://project/p-1 "],
    ["实体标识含中间 ASCII 空格", "nx://project/p 1"],
    ["实体标识含不换行空格 U+00A0", "nx://project/p\u00a01"],
    ["实体标识含全角空格 U+3000", "nx://project/p\u30001"],
    ["实体标识含前导全角空格 U+3000", "nx://project/\u3000p1"],
    ["实体标识含制表符 \\t", "nx://project/p\t1"],
    ["实体标识含换行符 \\n", "nx://project/p\n1"],
    ["实体标识含回车符 \\r", "nx://project/p\r1"],
    ["实体标识含 NUL 控制字符 \\u0000", "nx://project/p\u00001"],
    ["实体标识含 ESC 控制字符 \\u001b", "nx://project/p\u001b1"],
    ["实体标识含 DEL 控制字符 \\u007f", "nx://project/p\u007f1"],
    ["实体标识含 C1 控制字符 \\u009f", "nx://project/p\u009f1"],
    ["实体标识含行分隔符 U+2028", "nx://project/p\u20281"],
    ["实体标识含段分隔符 U+2029", "nx://project/p\u20291"],
    ["实体标识超过 160 字符上限（161 字符）", `nx://project/${"x".repeat(161)}`],
  ];

  it.each(invalidUriCases)("拒绝非法 URI：%s", (_label, uri) => {
    const parsed = parseOntologyUri(uri);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reason.length).toBeGreaterThan(0);
    }
    expect(isOntologyUri(uri)).toBe(false);
    expect(ontologyUriSchema.safeParse(uri).success).toBe(false);
  });

  const invalidPartsCases: ReadonlyArray<readonly [string, OntologyObjectType, string]> = [
    ["非字符串类型断言绕过", null as unknown as OntologyObjectType, "p-1"],
    ["空类型断言绕过", "" as OntologyObjectType, "p-1"],
    ["未知类型断言绕过", "tenant" as OntologyObjectType, "p-1"],
    ["非字符串标识断言绕过", "project", 123 as unknown as string],
    ["空标识", "project", ""],
    ["全空白标识（不换行空格）", "project", "\u00a0\u00a0"],
    ["首部空白标识", "project", " p-1"],
    ["尾部空白标识", "project", "p-1 "],
    ["内部空白标识", "project", "p 1"],
    ["控制字符标识", "project", "p\u00001"],
    ["U+2028 分隔符标识", "project", "p\u20281"],
    ["超 160 字符标识", "project", "a".repeat(ONTOLOGY_OBJECT_ID_MAX_LENGTH + 1)],
  ];

  it.each(invalidPartsCases)(
    "构造拦截（format 抛 RangeError、tryFormat 回 null）：%s",
    (_label, objectType, objectId) => {
      expect(() => formatOntologyUri(objectType, objectId)).toThrow(RangeError);
      expect(tryFormatOntologyUri(objectType, objectId)).toBeNull();
    },
  );

  it("非字符串运行时入参对 parseOntologyUri / isOntologyUri / ontologyUriSchema 零崩溃拒绝", () => {
    for (const nonString of [null, undefined, 123, {}, []]) {
      expect(parseOntologyUri(nonString as unknown as string).ok).toBe(false);
      expect(isOntologyUri(nonString as unknown as string)).toBe(false);
      expect(ontologyUriSchema.safeParse(nonString).success).toBe(false);
    }
  });
});
