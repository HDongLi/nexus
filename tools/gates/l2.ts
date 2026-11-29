// L2, minutes: integration tests, contract consistency, migration replay. Must pass before merging.
import { runGate } from "./run.ts";

process.exitCode = await runGate("L2", "分钟级：集成测试、契约一致性、迁移可重放", [
  // 集成套件第 4 片后 237 条（起真 git 与假助手进程）：无缓存实测 208–250 秒，180 秒是第 3 片后的值
  // （2026-11-29 收口校准）。假红的两层根因另修在 vitest 配置（testTimeout）与 SPAWNING/HEAVY。
  { name: "integration", command: "pnpm exec turbo run test:integration", budgetMs: 300000 },
  { name: "contracts", command: "node tools/contracts.ts --check", budgetMs: 30000 },
  { name: "migrations", command: "pnpm exec turbo run migrate:check", budgetMs: 60000 },
]);
