import { defineConfig } from "vitest/config";

// 单元测试（L1）：不渲染页面，只测纯函数。
// e2e/ 里只收 *.unit.ts（2026-12-04，T-0096 复核 R-01 到 R-03：端到端「跑哪几趟」的纯逻辑）：那个目录 Playwright 也在扫，
// *.test.ts、*.spec.ts 会被它当成走查加载，所以那边的单元测试另起一个后缀。
export default defineConfig({
  test: { include: ["src/**/*.test.ts", "e2e/**/*.unit.ts"] },
});
