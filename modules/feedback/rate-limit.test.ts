import { describe, expect, it } from "vitest";
import { createRateLimiter } from "./rate-limit.ts";
import { RATE_WINDOW_MS } from "./schemas.ts";

/** 限频的窗口（规格 FB-09；设计 11「验证」的单元那一行）：同一时刻第二条拒、拨 59 秒拒、拨 60 秒放；时钟注入。 */

function rig() {
  let at = Date.parse("2026-12-03T00:00:00.000Z");
  const limiter = createRateLimiter({
    now: () => new Date(at),
    windowMs: RATE_WINDOW_MS,
  });
  return { limiter, tick: (ms: number) => void (at += ms), now: () => at };
}

describe("限频", () => {
  it("同一账号 60 秒内的第二条拒，带向上取整的秒数；拨到 60 秒放行", () => {
    const { limiter, tick } = rig();
    expect(limiter.take("u")).toEqual({ ok: true });
    expect(limiter.take("u")).toEqual({ ok: false, retryAfterSeconds: 60 });
    tick(59_000);
    expect(limiter.take("u")).toEqual({ ok: false, retryAfterSeconds: 1 });
    tick(1_000);
    expect(limiter.take("u")).toEqual({ ok: true });
    // 放行的那一刻重新起算窗口。
    tick(30_000);
    expect(limiter.take("u")).toEqual({ ok: false, retryAfterSeconds: 30 });
  });

  it("两个账号各记各的；窗口可换", () => {
    const { limiter } = rig();
    expect(limiter.take("a")).toEqual({ ok: true });
    expect(limiter.take("b")).toEqual({ ok: true });
    const short = createRateLimiter({ now: () => new Date(0), windowMs: 1_000 });
    expect(short.take("a")).toEqual({ ok: true });
    expect(short.take("a")).toEqual({ ok: false, retryAfterSeconds: 1 });
  });
});
