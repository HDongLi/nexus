import { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv } from "@nexus/http-kit";
import { describe, expect, it } from "vitest";
import {
  HALL_PLACEHOLDER_SUMMARY,
  createHallModule,
  hallContract,
  hallStatusSchema,
} from "./index.ts";

describe("hall 名人堂占位模块", () => {
  it("用例与路由绑定返回严格契约形状的规划占位状态", async () => {
    const mod = createHallModule();
    const status = await mod.service.getStatus();
    expect(status).toEqual({
      status: "placeholder",
      enabled: false,
      summary: HALL_PLACEHOLDER_SUMMARY,
    });
    expect(hallStatusSchema.parse(status)).toEqual(status);
    expect(() => hallStatusSchema.parse({ ...status, extra: true })).toThrow();
  });

  it("唯一占位路由 GET /api/v1/hall/status 访问级别为 user，经 Hono 调用回 200", async () => {
    const mod = createHallModule();
    expect(mod.bindings.map((b) => b.access)).toEqual(["user"]);
    expect(hallContract.name).toBe("hall");
    expect(hallContract.routes).toHaveLength(1);
    expect(hallContract.routes[0]?.route.path).toBe("/api/v1/hall/status");
    expect(hallContract.routes[0]?.route.operationId).toBe("getHallStatus");

    const app = new OpenAPIHono<AppEnv>();
    for (const binding of mod.bindings) {
      app.openapi(binding.route, binding.handler as never);
    }
    const res = await app.request("/api/v1/hall/status");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "placeholder",
      enabled: false,
      summary: "名人堂模块处于规划占位阶段，暂未开放提名与投票。",
    });
  });
});
