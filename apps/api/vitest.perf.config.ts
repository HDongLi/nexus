import { defineConfig } from "vitest/config";

// 量测（pnpm gate:perf）：量数字的文件——路由的 p95、一拍的耗时、沙盒的预算，数字抄进模块卡。
// 它们的断言只设「不离谱」的宽线，不是验收，所以不进合并闸（L2）；满载的机器上这些数字没意义，
// 宽线还会被顶破（2026-11-29 实弹：带分析器的一轮里合入一拍的 p95 量到 5506 毫秒，线是 5000）。
// 三个套件各管各的：单元 src/**/*.test.ts（排掉下面两种）、集成 src/**/*.integration.test.ts、量测 src/**/*.perf.test.ts。
// 钩子与用例的超时照集成套件：同样开真库、起真进程，是同一种活。
export default defineConfig({
  test: {
    include: ["src/**/*.perf.test.ts"],
    hookTimeout: 30_000,
    testTimeout: 30_000,
    // 报告器写死 default：量测的数字是 console.log 打的，只有 default 报告器把它的输出成块印出来。
    // 智能体会话里 vitest 缺省换成 minimal，数字整段不印（2026-11-29 实弹：gate:perf 头一回跑绿了，两行数字没出来）。
    reporters: ["default"],
    // 文件串行跑（2026-12-01 T-0059 实弹）：五个量测文件并跑会自己把机器打满（CPU 91%、空闲内存掉到 2 GB），
    // 读接口的 p95 比单跑高三到八成——量测自己成了负载，量出来的就不是静机的数。一份量完再量下一份。
    fileParallelism: false,
  },
});
