import { createHallModule, type HallDeps, type HallModule } from "@nexus/hall";

/**
 * 名人堂极简占位模块组合根接线（2026-12-10 T-0120，设计 3B §2）。
 * 只读占位路由无副作用，all / dev / prod 三面均可安全挂载。
 */

export type HallOptions = HallDeps;

export function wireHall(options?: HallOptions): HallModule {
  return createHallModule(options);
}
