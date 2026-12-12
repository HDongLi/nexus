import { createServer } from "node:net";

/**
 * 回环端口池分配器（PR-09，设计 D2，2026-12-07）。
 * 仅从 [portMin, portMax] 范围挑选未预留且 127.0.0.1 可绑定的端口，防碰撞与防 SSRF 越界。
 */

export type PortProbe = (port: number) => Promise<boolean>;

export interface PortPool {
  /** 从池内挑一个可用端口并立即在内存预留；全满回 undefined。 */
  acquire(excluded?: ReadonlySet<number>): Promise<number | undefined>;
  /** 释放已预留端口，使其可被后续预览复用。 */
  release(port: number): void;
  /** 校验端口是否位于本池允许范围内（防 SSRF 第二道锁，PR-12）。 */
  isInRange(port: number): boolean;
  /** 当前内存预留数（排障与测试断言用）。 */
  reservedCount(): number;
  /**
   * 停机交还端口前确认本机 127.0.0.1:<port> 已可重新绑定（2026-12-12 Linux CI #131 实弹加固）：
   * 在端口仍由旧句柄独占预留期间消除子进程退出与内核释口微竞态，使 stop 回 200 后紧接的 start 立即可用。
   */
  waitUntilBindable?(port: number, timeoutMs?: number): Promise<boolean>;
}

export interface PortPoolOptions {
  portMin: number;
  portMax: number;
  probe?: PortProbe | undefined;
}

/** 异步探测本机 127.0.0.1:<port> 是否空闲可绑定（无任何同步调用，铁律 10）。 */
export function probeLoopbackPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    server.once("error", () => finish(false));
    server.once("listening", () => {
      server.close(() => finish(true));
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true });
  });
}

export function createPortPool(options: PortPoolOptions): PortPool {
  const { portMin, portMax } = options;
  if (!Number.isInteger(portMin) || !Number.isInteger(portMax) || portMax < portMin) {
    throw new Error(`端口池范围不合法：${String(portMin)}..${String(portMax)}`);
  }
  const probe = options.probe ?? probeLoopbackPort;
  const reserved = new Set<number>();
  const span = portMax - portMin + 1;
  let cursor = portMin;

  const advance = (current: number): number => (current >= portMax ? portMin : current + 1);

  return {
    async acquire(excluded) {
      for (let tried = 0; tried < span; tried += 1) {
        const candidate = cursor;
        cursor = advance(cursor);
        if (reserved.has(candidate) || excluded?.has(candidate)) continue;
        // 在异步探测前同步占位，防止并发请求同时挑中同一个空闲端口。
        reserved.add(candidate);
        const free = await probe(candidate).catch(() => false);
        if (free) return candidate;
        reserved.delete(candidate);
      }
      return undefined;
    },
    release(port) {
      reserved.delete(port);
    },
    isInRange(port) {
      return Number.isInteger(port) && port >= portMin && port <= portMax;
    },
    reservedCount() {
      return reserved.size;
    },
    async waitUntilBindable(port, timeoutMs = 1_500) {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      for (;;) {
        const free = await probe(port).catch(() => false);
        if (free) return true;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(15, remaining));
          timer.unref();
        });
      }
    },
  };
}
