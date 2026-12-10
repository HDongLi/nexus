import { bind, type AnyRouteBinding } from "@nexus/http-kit";
import { getHallStatusRoute, hallContract } from "./routes.ts";
import { HALL_PLACEHOLDER_SUMMARY, hallStatusSchema, type HallStatus } from "./schemas.ts";
import { createHallService, type HallDeps, type HallService } from "./service.ts";

/** 模块交给组合根挂载的路由绑定与用例门面。 */
export interface HallModule {
  bindings: readonly AnyRouteBinding[];
  service: HallService;
}

/**
 * 名人堂模块唯一出口（2026-12-10 T-0119，铁律 3、设计 3B §2）。
 */
export function createHallModule(deps: HallDeps = {}): HallModule {
  const service = createHallService(deps);
  return {
    service,
    bindings: [bind(getHallStatusRoute, async (c) => c.json(await service.getStatus(), 200))],
  };
}

export {
  HALL_PLACEHOLDER_SUMMARY,
  createHallService,
  getHallStatusRoute,
  hallContract,
  hallStatusSchema,
};
export type { HallDeps, HallService, HallStatus };
