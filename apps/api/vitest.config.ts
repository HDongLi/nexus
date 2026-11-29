import { defineConfig } from "vitest/config";

// 单元测试（L1）：不碰数据库、不起进程，几十毫秒一条。带数据库的放在 *.integration.test.ts，
// 量数字的放在 *.perf.test.ts（2026-11-29 T-0039）。后两种只差一个后缀，都被 include 的 *.test.ts 吞得进来，
// 所以两个都要排掉：排掉一个，量测文件（各带一两分钟的起进程）就会混进预算 30 秒的单元套件。
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["src/**/*.integration.test.ts", "src/**/*.perf.test.ts"],
  },
});
