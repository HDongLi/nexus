import { defineConfig } from "vitest/config";

// 2026-12-12 Linux CI #130 根治加固：stalker.test.ts、stalker-security.test.ts 与 subitems.test.ts
// 三个文件并行在 beforeAll 内冷启进程内 PGlite WASM 并重放全套迁移，此前仅 beforeAll 手写了 30s，
// 单测仍受缺省 5s testTimeout 与 afterAll 10s 约束。统一由包级配置放宽到 60s（纯上限保护，勿删）。
export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["**/*.integration.test.ts", "node_modules/**"],
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
