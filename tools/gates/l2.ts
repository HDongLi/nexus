// L2, minutes: integration tests, contract consistency, migration replay. Must pass before merging.
import { runGate } from "./run.ts";

process.exitCode = await runGate("L2", "分钟级：集成测试、契约一致性、迁移可重放", [
  // 集成套件第 5 片后 321 条（起真 git 与假助手进程；两个量测文件挪去了 pnpm gate:perf，T-0039）：
  // 开发机静机无缓存实测 315–326 秒，经 turbo 走这一步 318 秒（2026-11-30）；量测两个文件还在套件里时是 336–341 秒。
  // 持续集成那台机器反而快，同一步 157–199 秒（2026-11-30 查 #32、#33）：本机慢在起进程
  // （套件要起约三千个 git 进程，Windows 上每一个都贵），不是在白等。
  // 预算 420 秒按开发机静机实测加约三成余量定（编排者 2026-11-30 裁定，取代 300 秒）；
  // 再往下提速要动测试的隔离语义，另开卡。
  // 假红的两层根因另修在 vitest 配置（testTimeout）与 SPAWNING/HEAVY。
  { name: "integration", command: "pnpm exec turbo run test:integration", budgetMs: 420000 },
  { name: "contracts", command: "node tools/contracts.ts --check", budgetMs: 30000 },
  { name: "migrations", command: "pnpm exec turbo run migrate:check", budgetMs: 60000 },
]);
