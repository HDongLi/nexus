/**
 * `@nexus/timers` 唯一出口：定时器的形状、真实现、测试用的假实现（设计 06b「定时器小包」，2026-11-30）。
 * 不含业务、零依赖；模块和应用只准 import 这一个文件。会话、队列、服务器三个模块和发布模块都从这里拿定时器。
 */
export { createRealTimers, type TimerHandle, type Timers } from "./real.ts";
export { createFakeClockTimers, type FakeClock, type FakeTimers } from "./fake.ts";
