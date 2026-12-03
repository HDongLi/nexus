import { SELFTEST_RUN } from "./events.ts";
import { runSelftestSamples, selftestPassed } from "./rules.ts";
import { LIMITS, type SelftestShape } from "./schemas.ts";
import type { InspectionContext } from "./shared.ts";

/**
 * 自检（规格 IN-18 到 IN-20；设计 12「自检」，2026-12-03 T-0095）：两条内置样例过**规则层本身**（不经闸、不调模型层）。
 * 关着闸时照样跑、结果照旧；响应里带闸现在开着还是关着（gateEnabled 由调用方从配置快照读），页面两样都显示，
 * 不把「闸关着」说成「安检坏了」。不写库；发一条 inspection.selftest.run（passed、第一条样例的 hits），不带样例的正文。
 * 自检不成功不是请求失败。
 */
export async function runSelftest(
  ctx: InspectionContext,
  gateEnabled: boolean,
  actorId: string,
  traceId: string | undefined,
): Promise<SelftestShape> {
  const samples = runSelftestSamples(LIMITS.selftestTextMaxCodepoints);
  const passed = selftestPassed(samples);
  await ctx.emit(undefined, SELFTEST_RUN, { passed, hits: samples[0].hits, actorId }, traceId);
  return { passed, gateEnabled, samples };
}
