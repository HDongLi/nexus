import { z } from "zod";

/**
 * 名人堂占位模块纯数据 Schema（2026-12-10 T-0119，设计 3B §2）。
 * 仅依赖 zod，供路由声明、用例与契约测试共用（铁律 5）。
 */

export const HALL_PLACEHOLDER_SUMMARY = "名人堂模块处于规划占位阶段，暂未开放提名与投票。" as const;

export const hallStatusSchema = z.strictObject({
  status: z.literal("placeholder"),
  enabled: z.literal(false),
  summary: z.string(),
});

export type HallStatus = z.output<typeof hallStatusSchema>;
