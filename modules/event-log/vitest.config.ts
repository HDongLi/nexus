import { defineConfig } from "vitest/config";

// 2026-12-12 Linux CI #130 实弹修复：event-log.test.ts 在 beforeAll 内冷启进程内 PGlite WASM，
// 且单测含 205/505 次顺序写库；2 核 CI 上 turbo run test 并行拉起全仓测试时，缺省的 10s hookTimeout
// 与 5s testTimeout 会在 CPU 争抢下触发假红（CI #130 Node 24/26 双路均死在 beforeAll 10000ms）。
// 与 apps/api、modules/ontology 的集成配置口径一致，放宽钩子与单测超时到 60s（纯上限保护，正常通过仍为亚秒级，勿删）。
export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["**/*.integration.test.ts", "node_modules/**"],
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
