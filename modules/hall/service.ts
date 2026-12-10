import { HALL_PLACEHOLDER_SUMMARY, type HallStatus } from "./schemas.ts";

/**
 * 名人堂占位模块用例（2026-12-10 T-0119，设计 3B §2）。
 * 零数据库与后台定时器副作用，固定返回规划占位状态。
 */

export interface HallDeps {
  /** 预留演进依赖槽位；占位期无外部依赖。 */
  readonly summary?: string | undefined;
}

export interface HallService {
  getStatus(): Promise<HallStatus>;
}

export function createHallService(deps: HallDeps = {}): HallService {
  const summary = deps.summary ?? HALL_PLACEHOLDER_SUMMARY;
  return {
    async getStatus(): Promise<HallStatus> {
      return {
        status: "placeholder",
        enabled: false,
        summary,
      };
    },
  };
}
