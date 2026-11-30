/**
 * 定时器的形状和真实现（设计 06b「定时器小包」，2026-11-30 第 6 片第二波）。
 *
 * 定时器是各模块的构造参数：用例不直接调 setTimeout，测试换成拨表就着的假队列，超时和提醒不用真等
 * （规格 A-14、A-22、Q-45）。形状原先住在会话模块的 shared.ts，队列、服务器两个模块为了它去借会话的出口——
 * 两个模块没有业务往来，只为一个工具形状多出一条依赖；假实现在仓里有过四份拷贝。这一包把形状、真实现、
 * 假实现合成一份，不含业务、零依赖、不许反向依赖模块（packages/ 的规矩）。
 *
 * 形状和真实现住在同一个文件、假实现只借形状：出口文件（index.ts）只转出口，不参与任何 import 环。
 */

/** 定时器的句柄：只认得出来是哪一只，不看得到别的。 */
export interface TimerHandle {
  readonly id: number;
}

export interface Timers {
  set(callback: () => void, delayMs: number): TimerHandle;
  clear(handle: TimerHandle): void;
}

/** 真实现：真 setTimeout，每一个都 unref——定时器不许自己吊住平台进程。会话模块 process.ts 的实现原样搬来。 */
export function createRealTimers(): Timers {
  const live = new Map<number, NodeJS.Timeout>();
  let counter = 0;
  return {
    set(callback, delayMs) {
      counter += 1;
      const id = counter;
      const timer = setTimeout(() => {
        live.delete(id);
        callback();
      }, delayMs);
      timer.unref();
      live.set(id, timer);
      return { id };
    },
    clear(handle) {
      const timer = live.get(handle.id);
      if (timer !== undefined) {
        clearTimeout(timer);
        live.delete(handle.id);
      }
    },
  };
}
