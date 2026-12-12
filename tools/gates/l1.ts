// L1, tens of seconds: type check and unit tests. Must pass before opening a pull request.
import { availableParallelism } from "node:os";
import { runGate } from "./run.ts";

// 2026-12-12 Linux CI #130 实弹修复：turbo 缺省 --concurrency=10 不看宿主机核数，在 2 核 CI 上会同时拉起
// 10 个包的 vitest（每包再分叉 worker），多个冷启 PGlite WASM 的模块互相争抢 CPU 导致 10s 钩子超时假红。
// 按逻辑核数收敛（上限维持 turbo 缺省 10，2 核 CI 收敛到 2，多核开发机不降速），并传纯整数避开 Windows cmd % 转义。
const UNIT_CONCURRENCY = Math.min(10, Math.max(1, availableParallelism()));

process.exitCode = await runGate("L1", "十秒级：类型检查、单元测试", [
  // 四个业务模块后无缓存实测 13.3 秒（2026-11-29 第 4 片收口校准），15 秒是骨架期的初值、已贴线。
  { name: "typecheck", command: "pnpm exec turbo run typecheck", budgetMs: 20000 },
  // 单元套件第 1–3 片后长到三百多条：无缓存实测 23.8 秒，15 秒是骨架期的初值（2026-11-29 收口校准）。
  // 第 5 片（队列模块与队列页）后无缓存实测 30.8 秒（编排者的机器）到 40.4 秒（审查代理同时报的数），
  // 30 秒的线每次都超、成了不响的警报（2026-11-30 收口校准，任务书 §6.5 同步改 ≤ 45 秒）。
  {
    name: "unit",
    command: `pnpm exec turbo run test --concurrency=${UNIT_CONCURRENCY}`,
    budgetMs: 45000,
  },
  // 工具层自己也有测试：闸的重闸互斥用 Node 自带的测试器（2026-11-27），不为工具层再引一个测试框架。
  // 试用启动器的纯函数也是它（2026-11-30 T-0057）：不接进闸的测试等于没有。
  // 服务器形态那四个测试文件也是它（2026-12-02 T-0070）：改成认 tools 下全部的测试文件，别再漏。
  {
    name: "tools",
    command: 'node --test "tools/gates/*.test.ts" "tools/*.test.ts" && pnpm run typecheck:root',
    budgetMs: 10000,
  },
]);
