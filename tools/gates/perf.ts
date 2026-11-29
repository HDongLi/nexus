// PERF: measurements, not a gate. The perf files measure numbers that are copied into the module
// cards (route p95, the cost of a queue tick, sandbox budgets). Their assertions only bound "not
// absurd", so nothing here decides whether a change may merge, and CI does not run it.
import { runGate } from "./run.ts";

process.exitCode = await runGate("PERF", "量测：数字记进模块卡，不当验收", [
  // 直接起，不经 turbo：turbo.json 里没有 test:perf，这一道是人要记数字时手跑的。
  { name: "perf", command: "pnpm --filter @nexus/api test:perf" },
]);
