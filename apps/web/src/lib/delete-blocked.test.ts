import { describe, expect, it } from "vitest";
import {
  blockLines,
  deleteBlockedDetail,
  deleteForbiddenDetail,
  DELETE_BLOCK_LINES,
  DELETE_BLOCKERS,
  orderBlockers,
} from "./delete-blocked.ts";

describe("删除被挡的情形（规格 P-41，设计 08「页面」）", () => {
  it("五个值的次序固定，和后端 DELETE_BLOCKERS 一致", () => {
    expect(DELETE_BLOCKERS).toEqual([
      "session_running",
      "sandbox_active",
      "task_open",
      "binding_enabled",
      "release_in_flight",
    ]);
  });

  it("每个原因码都有「是什么」「去哪儿」两句话，去哪儿点得出是哪一页", () => {
    for (const reason of DELETE_BLOCKERS) {
      const line = DELETE_BLOCK_LINES[reason];
      expect(line.what.length, reason).toBeGreaterThan(4);
      expect(line.where, reason).toMatch(/^(会话页|队列页|服务器页)：/);
    }
  });

  it("orderBlockers：只收五个值里的，去重，照表排，不是数组当没给", () => {
    expect(
      orderBlockers(["release_in_flight", "task_open", "task_open", "bogus", 7, null]),
    ).toEqual(["task_open", "release_in_flight"]);
    expect(orderBlockers([])).toEqual([]);
    expect(orderBlockers(undefined)).toEqual([]);
    expect(orderBlockers("session_running")).toEqual([]);
  });

  it("blockLines 和 deleteBlockedDetail 说的是同一批情形", () => {
    const reasons = orderBlockers(["binding_enabled", "session_running"]);
    expect(blockLines(reasons)).toEqual([
      DELETE_BLOCK_LINES.session_running,
      DELETE_BLOCK_LINES.binding_enabled,
    ]);
    const detail = deleteBlockedDetail(reasons);
    for (const line of blockLines(reasons)) expect(detail).toContain(line.what);
    expect(detail).toContain("先处理这些再删");
    expect(detail).toContain("什么都没有动");
  });

  it("服务器一个原因都没给：不下结论是哪一种，只说被挡了", () => {
    expect(deleteBlockedDetail([])).toBe("有东西挡着先处理这些再删。工程原样，什么都没有动。");
    expect(blockLines([])).toEqual([]);
  });

  it("403 的正文：服务器的话优先（说「删除」），空白的当没给", () => {
    expect(deleteForbiddenDetail("只有创建者和管理员能删除这个工程")).toBe(
      "只有创建者和管理员能删除这个工程",
    );
    expect(deleteForbiddenDetail("  \t")).toBe("只有创建者和管理员能删除这个工程。");
  });
});
