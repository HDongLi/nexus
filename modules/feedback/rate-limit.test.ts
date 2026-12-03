import { describe, expect, it } from "vitest";
import { createRateLimiter, type RateLimiter } from "./rate-limit.ts";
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

/** 过了的那一次交回的时刻（没过就让用例当场红）。 */
function takeAt(limiter: RateLimiter, key: string): number {
  const result = limiter.take(key);
  if (!result.ok)
    throw new Error(`本该过的一次被拒了：还要等 ${String(result.retryAfterSeconds)} 秒`);
  return result.at;
}

describe("限频", () => {
  it("同一账号 60 秒内的第二条拒，带向上取整的秒数；拨到 60 秒放行", () => {
    const { limiter, tick } = rig();
    expect(takeAt(limiter, "u")).toBe(Date.parse("2026-12-03T00:00:00.000Z"));
    expect(limiter.take("u")).toEqual({ ok: false, retryAfterSeconds: 60 });
    tick(59_000);
    expect(limiter.take("u")).toEqual({ ok: false, retryAfterSeconds: 1 });
    tick(1_000);
    expect(takeAt(limiter, "u")).toBe(Date.parse("2026-12-03T00:01:00.000Z"));
    // 放行的那一刻重新起算窗口。
    tick(30_000);
    expect(limiter.take("u")).toEqual({ ok: false, retryAfterSeconds: 30 });
  });

  it("两个账号各记各的；窗口可换", () => {
    const { limiter } = rig();
    expect(takeAt(limiter, "a")).toBe(Date.parse("2026-12-03T00:00:00.000Z"));
    expect(takeAt(limiter, "b")).toBe(Date.parse("2026-12-03T00:00:00.000Z"));
    const short = createRateLimiter({ now: () => new Date(0), windowMs: 1_000 });
    expect(takeAt(short, "a")).toBe(0);
    expect(short.take("a")).toEqual({ ok: false, retryAfterSeconds: 1 });
  });

  it("收回（审查 D-02）：凭刚才交回的时刻还回去，同一时刻再查照常过；时刻对不上（表里已被别人重新记过）就不动", () => {
    const { limiter, tick } = rig();
    const first = takeAt(limiter, "u");
    limiter.giveBack("u", first + 1);
    expect(limiter.take("u")).toEqual({ ok: false, retryAfterSeconds: 60 });
    limiter.giveBack("u", first);
    expect(takeAt(limiter, "u")).toBe(first);
    // 过了一整个窗口、别人重新记过之后，旧时刻的收回不动新记录；新时刻的收回才管用。
    tick(RATE_WINDOW_MS + 5_000);
    const second = takeAt(limiter, "u");
    tick(5_000);
    limiter.giveBack("u", first);
    expect(limiter.take("u")).toEqual({ ok: false, retryAfterSeconds: 55 });
    limiter.giveBack("u", second);
    expect(takeAt(limiter, "u")).toBe(second + 5_000);
  });
});
