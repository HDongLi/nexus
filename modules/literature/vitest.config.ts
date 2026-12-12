import { defineConfig } from "vitest/config";

// 2026-12-12 Linux CI #130 根治加固：literature.test.ts 与 taxonomy-service.test.ts 并行在 beforeAll
// 内冷启进程内 PGlite WASM 并重放全套迁移，此前仅 beforeAll 手写了 30s，多步写库单测仍受缺省 5s
// testTimeout 与 afterAll 10s 约束。统一由包级配置放宽到 60s（纯上限保护，勿删）。
export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["**/*.integration.test.ts", "node_modules/**"],
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
