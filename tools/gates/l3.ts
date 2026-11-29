// L3, before a release: end-to-end through the real entry shape.
// 2026-11-30: the title used to promise a real-Postgres replay and performance budgets too; neither is wired
// into this gate. Measurements live in `pnpm gate:perf` (numbers go into the module cards, not a pass/fail line),
// and the real-Postgres replay is still an open item in the charter (§6.5). Say what the gate runs.
import { runGate } from "./run.ts";

process.exitCode = await runGate("L3", "发布前：端到端", [
  { name: "e2e", command: "pnpm exec turbo run e2e" },
]);
