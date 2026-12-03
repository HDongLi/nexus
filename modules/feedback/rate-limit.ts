/**
 * 进程内的限频（规格 FB-09，设计 11「限频」）：一个账号多久之内只许提交或留言一次。
 * 记在进程内存里（账号编号 → 上一次落库的时刻），窗口和时钟都是构造进来的——测试拨表靠这个；
 * 多实例那天另议是有意的：每个进程各记各的，规格写明了是这个初值。
 *
 * 查与记是同步的一步：两个并发请求同时到，只有一个过得去（单线程里 Map 的读和写之间不让出事件循环）。
 * 请求路径上只有一次内存读写，没有阻塞调用（铁律 10）。
 */

export interface RateLimiter {
  /** 查一次；过了就当场记下此刻。没过回还要等多久（向上取整的秒数）。 */
  take(key: string): { ok: true } | { ok: false; retryAfterSeconds: number };
}

export function createRateLimiter(deps: { now: () => Date; windowMs: number }): RateLimiter {
  const last = new Map<string, number>();
  return {
    take(key) {
      const at = deps.now().getTime();
      const previous = last.get(key);
      if (previous !== undefined && at - previous < deps.windowMs) {
        return {
          ok: false,
          retryAfterSeconds: Math.ceil((deps.windowMs - (at - previous)) / 1000),
        };
      }
      last.set(key, at);
      return { ok: true };
    },
  };
}
