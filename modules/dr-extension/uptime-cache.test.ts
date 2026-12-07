import { describe, expect, it } from "vitest";
import { createFakeUptimeMonitor } from "./testing/fake-uptime.ts";
import { createUptimeCache } from "./uptime-cache.ts";

describe("外部存活监控单飞缓存、降级窗与 3 秒刷新冷却（规格 DR-16）", () => {
  it("30s 新鲜缓存、并发单飞合并、上游故障降级缓存与过期不可用、3s 强制刷新冷却", async () => {
    let nowMs = Date.parse("2026-12-07T10:00:00.000Z");
    const fake = createFakeUptimeMonitor([
      {
        id: "1",
        name: "生产应用",
        group: "核心",
        status: "up",
        uptime24h: 99.9,
        pingMs: 12,
        checkedAt: "2026-12-07T10:00:00.000Z",
      },
    ]);
    fake.delayMs = 20;

    const cache = createUptimeCache({
      adapter: fake.adapter,
      cacheTtlMs: 30_000,
      staleTtlMs: 300_000,
      refreshCooldownMs: 3_000,
      now: () => new Date(nowMs),
    });

    // 1. 并发 5 个请求单飞合并为 1 次上游调用
    const burst = await Promise.all([
      cache.getStatus(),
      cache.getStatus(),
      cache.getStatus(),
      cache.getStatus(),
      cache.getStatus(),
    ]);
    expect(fake.calls).toBe(1);
    expect(
      burst.every((r) => r.state === "ok" && r.cached === false && r.monitors.length === 1),
    ).toBe(true);

    // 2. 29 秒内命中新鲜缓存，不发上游请求
    fake.delayMs = 0;
    nowMs += 29_000;
    const hit = await cache.getStatus();
    expect(fake.calls).toBe(1);
    expect(hit.state).toBe("ok");
    expect(hit.cached).toBe(true);

    // 3. 显式 refresh=true 触发强制拉取，随后 3 秒内冷却不重复打上游
    const refreshed = await cache.getStatus(true);
    expect(fake.calls).toBe(2);
    expect(refreshed.cached).toBe(false);

    nowMs += 2_000;
    const cooled = await cache.getStatus(true);
    expect(fake.calls).toBe(2);
    expect(cooled.cached).toBe(true);

    // 4. 满 3 秒后再 refresh 且上游故障：降级窗内回 degraded 并保留缓存监控项
    nowMs += 1_000;
    fake.failKind = "unreachable";
    const degraded = await cache.getStatus(true);
    expect(fake.calls).toBe(3);
    expect(degraded.state).toBe("degraded");
    expect(degraded.cached).toBe(true);
    expect(degraded.monitors).toHaveLength(1);
    expect(degraded.reason.length).toBeGreaterThan(0);

    // 5. 超过 300 秒降级窗后：回 unavailable 且 monitors 为空
    nowMs += 301_000;
    const unavailable = await cache.getStatus();
    expect(fake.calls).toBe(4);
    expect(unavailable.state).toBe("unavailable");
    expect(unavailable.cached).toBe(false);
    expect(unavailable.monitors).toEqual([]);
    expect(unavailable.summary).toEqual({ total: 0, up: 0, down: 0, degraded: 0 });

    await cache.shutdown();
  });

  it("冷启动即遇上游故障回 unavailable", async () => {
    const fake = createFakeUptimeMonitor();
    fake.failKind = "timed_out";
    const cache = createUptimeCache({ adapter: fake.adapter });
    const status = await cache.getStatus();
    expect(status.state).toBe("unavailable");
    expect(status.monitors).toEqual([]);
    expect(status.fetchedAt).toBe("");
  });
});
