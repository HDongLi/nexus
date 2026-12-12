import { defineConfig } from "vitest/config";

// 2026-12-12 Linux CI #130 排查顺带加固：http-proxy.test.ts 与 process.test.ts 在 L1 内拉起真实 Node 子进程
// （前者子进程自身 timeout 设为 15s），缺省 5s testTimeout 在 2 核 CI 并行争抢下会先于子进程超时误杀单测。
// 统一放宽钩子与单测超时到 30s（纯上限保护，正常通过仍为亚秒级，勿删）。
export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["**/*.integration.test.ts", "node_modules/**"],
    hookTimeout: 30_000,
    testTimeout: 30_000,
  },
});
