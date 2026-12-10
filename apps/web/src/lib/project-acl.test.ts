import { describe, expect, it } from "vitest";
import type { Person } from "./people.ts";
import {
  canRemoveProjectAdmin,
  explainProjectAclFailure,
  filterGroupsByQuery,
  filterPeopleByQuery,
  formatProdAccessSummary,
  hasRemovedProjectAdmins,
  parseProdSearch,
  sameIdSet,
  toggleIdSelection,
  type AvailableGroupSummary,
} from "./project-acl.ts";

const PEOPLE: readonly Person[] = [
  {
    id: "10000000-0000-4000-8000-000000000001",
    username: "alice",
    displayName: "张敏",
    isAdmin: false,
  },
  {
    id: "10000000-0000-4000-8000-000000000002",
    username: "bob_dev",
    displayName: "王强",
    isAdmin: false,
  },
];

const GROUPS: readonly AvailableGroupSummary[] = [
  { id: "20000000-0000-4000-8000-000000000001", name: "运营一组", memberCount: 3 },
  { id: "20000000-0000-4000-8000-000000000002", name: "QA 验收组", memberCount: 5 },
];

describe("project-acl 纯规则", () => {
  it("按显示名与用户名忽略大小写过滤人员与用户组", () => {
    expect(filterPeopleByQuery(PEOPLE, "  ").map((p) => p.username)).toEqual(["alice", "bob_dev"]);
    expect(filterPeopleByQuery(PEOPLE, "BOB").map((p) => p.username)).toEqual(["bob_dev"]);
    expect(filterPeopleByQuery(PEOPLE, "张").map((p) => p.username)).toEqual(["alice"]);
    expect(filterGroupsByQuery(GROUPS, "qa").map((g) => g.name)).toEqual(["QA 验收组"]);
  });

  it("切换编号选中并忽略顺序比较集合相等性", () => {
    const added = toggleIdSelection(["a"], "b");
    expect(added).toEqual(["a", "b"]);
    expect(sameIdSet(added, ["b", "a"])).toBe(true);
    expect(toggleIdSelection(added, "a")).toEqual(["b"]);
    expect(sameIdSet(["a"], ["b"])).toBe(false);
  });

  it("禁止清空最后一名工程管理员并准确识别管理员移除", () => {
    expect(canRemoveProjectAdmin(["u1"], "u1")).toBe(false);
    expect(canRemoveProjectAdmin(["u1", "u2"], "u1")).toBe(true);
    expect(canRemoveProjectAdmin(["u1", "u2"], "u3")).toBe(false);
    expect(hasRemovedProjectAdmins(["u1"], ["u1", "u2"])).toBe(false);
    expect(hasRemovedProjectAdmins(["u1", "u2"], ["u2"])).toBe(true);
  });

  it("格式化访问组与直接用户覆盖摘要并解析 /prod 深链", () => {
    expect(formatProdAccessSummary(2, 3)).toBe("已授权 2 个用户组 · 3 名直接用户");
    expect(formatProdAccessSummary(1)).toBe("已授权 1 个用户组 · 0 名直接用户");
    expect(parseProdSearch({ project: "10000000-0000-4000-8000-000000000001" })).toEqual({
      project: "10000000-0000-4000-8000-000000000001",
    });
    expect(parseProdSearch({ project: "not-a-uuid" })).toEqual({});
  });

  it("翻译 projects_forbidden 为两级管理员权限提示", () => {
    const exp = explainProjectAclFailure({
      status: 403,
      code: "projects_forbidden",
      message: "forbidden",
      requestId: "req-1",
    });
    expect(exp.title).toBe("权限不够");
    expect(exp.detail).toContain("工程管理员");
  });
});
