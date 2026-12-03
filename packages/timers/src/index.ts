/**
 * `@nexus/timers` 唯一出口：定时器的形状、真实现、测试用的假实现（设计 06b「定时器小包」，2026-11-30），
 * 外加按需醒来的派工器和一拍的异常隔离（2026-12-03 T-0089 从队列模块原样搬来，设计 09 裁决 2）。
 * 不含业务、零依赖；模块和应用只准 import 这一个文件。会话、队列、服务器、发布、数据工单五个模块都从这里拿定时器。
 */
export { createRealTimers, type TimerHandle, type Timers } from "./real.ts";
export { createFakeClockTimers, type FakeClock, type FakeTimers } from "./fake.ts";
export { createDispatcher, type Dispatcher, type DispatcherDeps } from "./dispatcher.ts";
export {
  createLogThrottle,
  firstLineOf,
  guarded,
  type LogThrottle,
  type ThrottleDecision,
  type ThrottleLog,
} from "./throttle.ts";
