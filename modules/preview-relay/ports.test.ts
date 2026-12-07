import { describe, expect, it } from "vitest";
import { createPortPool } from "./ports.ts";

describe("回环端口池分配器（PR-09）", () => {
  it("跳过外部已占端口与库排除端口，耗尽回 undefined，释放后可复用", async () => {
    const occupied = new Set([19501]);
    const pool = createPortPool({
      portMin: 19500,
      portMax: 19502,
      probe: async (port) => !occupied.has(port),
    });

    expect(pool.isInRange(19500)).toBe(true);
    expect(pool.isInRange(19502)).toBe(true);
    expect(pool.isInRange(19499)).toBe(false);
    expect(pool.isInRange(19503)).toBe(false);

    const first = await pool.acquire();
    expect(first).toBe(19500);

    const second = await pool.acquire();
    expect(second).toBe(19502);

    const third = await pool.acquire();
    expect(third).toBeUndefined();

    pool.release(19500);
    expect(await pool.acquire(new Set([19500]))).toBeUndefined();
    expect(await pool.acquire()).toBe(19500);
  });

  it("并发 acquire 绝不将同一空闲端口分配给两个工程", async () => {
    const pool = createPortPool({
      portMin: 19600,
      portMax: 19601,
      probe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return true;
      },
    });
    const [a, b, c] = await Promise.all([pool.acquire(), pool.acquire(), pool.acquire()]);
    const got = [a, b, c].filter((p): p is number => p !== undefined);
    expect(got).toHaveLength(2);
    expect(new Set(got).size).toBe(2);
    expect(pool.reservedCount()).toBe(2);
  });
});
