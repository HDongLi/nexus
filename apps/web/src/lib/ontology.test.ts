import { describe, expect, it } from "vitest";
import {
  EMPTY_ONTOLOGY_FILTER,
  ONTOLOGY_OBJECT_TYPE_OPTIONS,
  ONTOLOGY_RELATION_OPTIONS,
  buildOntologyObjectsQuery,
  explainOntologyFailure,
  formatOntologyAttributes,
  formatOntologyDurationSeconds,
  hasActiveOntologyFilter,
  mutabilityBadgeOf,
  ontologyLifecycleBadgeOf,
  ontologyObjectTypeLabel,
  ontologyRelationLabel,
  parseOntologySearch,
  parseOntologyUriClient,
} from "./ontology.ts";

describe("ontology 企业纯粹客观本体纯逻辑（T-0138）", () => {
  it("规范 nx://<type>/<id> URI 解析覆盖全部 10 类对象并兼容冒号与子斜杠，拒绝非法输入", () => {
    expect(ONTOLOGY_OBJECT_TYPE_OPTIONS).toHaveLength(10);
    expect(ONTOLOGY_RELATION_OPTIONS).toHaveLength(6);

    expect(parseOntologyUriClient("nx://project/11111111-1111-4111-8111-111111111111")).toEqual({
      objectType: "project",
      objectId: "11111111-1111-4111-8111-111111111111",
    });
    expect(parseOntologyUriClient("nx://agent_role/func:abcd-01")).toEqual({
      objectType: "agent_role",
      objectId: "func:abcd-01",
    });
    expect(parseOntologyUriClient("nx://ai_route/local:text")).toEqual({
      objectType: "ai_route",
      objectId: "local:text",
    });
    expect(parseOntologyUriClient("nx://external/sap/ORD-01")).toEqual({
      objectType: "external",
      objectId: "sap/ORD-01",
    });

    expect(parseOntologyUriClient("http://project/1")).toBeNull();
    expect(parseOntologyUriClient("nx://unknown/1")).toBeNull();
    expect(parseOntologyUriClient("nx://project/")).toBeNull();
    expect(parseOntologyUriClient("nx://project/bad id")).toBeNull();
  });

  it("URL 搜索参数、列表查询构造与中文标签/徽标映射准确", () => {
    expect(
      parseOntologySearch({
        uri: "nx://mcp_server/srv-1",
        q: "  ledger ",
      }),
    ).toEqual({
      uri: "nx://mcp_server/srv-1",
      q: "ledger",
    });
    expect(parseOntologySearch({ uri: "invalid://x/y", objectType: "bad" })).toEqual({});

    expect(hasActiveOntologyFilter(EMPTY_ONTOLOGY_FILTER)).toBe(false);
    const active = {
      q: "  payment ",
      objectType: "mcp_server" as const,
      lifecycleState: "active" as const,
      relation: "exposes_tool" as const,
    };
    expect(hasActiveOntologyFilter(active)).toBe(true);
    expect(buildOntologyObjectsQuery(active)).toEqual({
      limit: 100,
      q: "payment",
      objectType: "mcp_server",
      lifecycleState: "active",
      relation: "exposes_tool",
    });

    expect(ontologyObjectTypeLabel("mcp_server")).toBe("MCP 服务器");
    expect(ontologyRelationLabel("exposes_tool")).toBe("装配暴露");
    expect(ontologyLifecycleBadgeOf("active")).toEqual({ tone: "ok", label: "活跃" });
    expect(ontologyLifecycleBadgeOf("retired")).toEqual({ tone: "neutral", label: "已退役" });
    expect(mutabilityBadgeOf("read_only")).toEqual({ tone: "neutral", label: "只读查询" });
    expect(mutabilityBadgeOf("reversible_write")).toEqual({ tone: "warn", label: "可逆写入" });
    expect(mutabilityBadgeOf("critical_write")).toEqual({ tone: "fail", label: "高危关键写" });
  });

  it("客观属性格式化正确翻译 mutability、responseSlaSeconds 与 targetObjectTypes，并解释 404 错误", () => {
    expect(formatOntologyDurationSeconds(600)).toBe("600 秒（10 分钟）");
    expect(formatOntologyDurationSeconds(3600)).toBe("3600 秒（1 小时）");

    const entries = formatOntologyAttributes({
      mutability: "critical_write",
      targetObjectTypes: ["project", "release"],
      responseSlaSeconds: 900,
      enabled: true,
      emptyVal: "",
    });
    expect(entries).toEqual([
      { key: "mutability", label: "客观物理可变性", value: "高危关键写 (critical_write)" },
      { key: "targetObjectTypes", label: "关联目标实体类型", value: "工程、发布单" },
      { key: "responseSlaSeconds", label: "岗位接球响应时限", value: "900 秒（15 分钟）" },
      { key: "enabled", label: "启用状态", value: "是" },
    ]);

    const notFound = explainOntologyFailure({
      status: 404,
      code: "ontology_object_not_found",
      message: "not found",
      requestId: "req-ont-404",
    });
    expect(notFound.title).toBe("找不到该本体对象");
  });
});
