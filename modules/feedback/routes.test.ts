import { feedbackContract } from "./index.ts";
import { describe, expect, it } from "vitest";

/** 十条路由的声明（规格 FB-01、FB-34 的模块内那一半）：访问级别、方法、路径；没有 delete。 */

describe("十条路由的声明", () => {
  const routes = [...feedbackContract.routes];

  it("恰好十条：user 四条、admin 六条，次序照规格的表", () => {
    expect(routes.map((declared) => declared.access)).toEqual([
      "user",
      "user",
      "user",
      "user",
      "admin",
      "admin",
      "admin",
      "admin",
      "admin",
      "admin",
    ]);
  });

  it("方法与路径照表；没有 delete", () => {
    expect(routes.map((declared) => `${declared.route.method} ${declared.route.path}`)).toEqual([
      "post /api/v1/feedback",
      "get /api/v1/feedback/mine",
      "put /api/v1/feedback/{feedbackId}/like",
      "post /api/v1/feedback/{feedbackId}/replies",
      "get /api/v1/feedback",
      "get /api/v1/feedback/counts",
      "post /api/v1/feedback/{feedbackId}/accept",
      "post /api/v1/feedback/{feedbackId}/reject",
      "post /api/v1/feedback/{feedbackId}/question",
      "post /api/v1/feedback/{feedbackId}/note",
    ]);
    expect(routes.some((declared) => (declared.route.method as string) === "delete")).toBe(false);
  });
});
