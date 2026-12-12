import { defineConfig } from "vitest/config";

// 2026-12-12 Linux CI #130 根治加固：cybernetics.test.ts 与 guardrail.test.ts 均在 L1 内冷启进程内
// PGlite WASM 并重放全套迁移；2 核 CI 并行跑全仓测试时，缺省的 10s hookTimeout 与 5s testTimeout
// 会在 CPU 争抢下触发假红。统一由包级配置放宽到 60s（纯上限保护，正常通过仍为秒级，勿删）。
export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["**/*.integration.test.ts", "node_modules/**"],
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
