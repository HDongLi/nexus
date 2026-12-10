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

  it("缓存超 300s 后上游失败必须失效旧缓存，3s 冷却窗内再 refresh=true 不得吐过期快照（DR-16 回归）", async () => {
    let nowMs = Date.parse("2026-12-10T01:00:00.000Z");
    const fake = createFakeUptimeMonitor([
      {
        id: "1",
        name: "主门户",
        group: "核心",
        status: "up",
        uptime24h: 100,
        pingMs: 8,
        checkedAt: "2026-12-10T01:00:00.000Z",
      },
    ]);
    const cache = createUptimeCache({
      adapter: fake.adapter,
      cacheTtlMs: 30_000,
      staleTtlMs: 300_000,
      refreshCooldownMs: 3_000,
      now: () => new Date(nowMs),
    });

    // t=0 拉取成功，缓存记为 ok
    const initial = await cache.getStatus();
    expect(initial.state).toBe("ok");
    expect(fake.calls).toBe(1);

    // 场景 A：t=301s（超 300s 降级上限）调 refresh=true 且上游故障 -> 回 unavailable 并清掉过期缓存
    nowMs += 301_000;
    fake.failKind = "unreachable";
    const expiredRefresh = await cache.getStatus(true);
    expect(expiredRefresh.state).toBe("unavailable");
    expect(expiredRefresh.cached).toBe(false);
    expect(expiredRefresh.monitors).toEqual([]);
    expect(fake.calls).toBe(2);

    // t=302s（位于 3s 冷却窗内）再次调 refresh=true：绝不吐出 t=0 的 ok 过期缓存
    nowMs += 1_000;
    const withinCooldown = await cache.getStatus(true);
    expect(withinCooldown.state).toBe("unavailable");
    expect(withinCooldown.cached).toBe(false);
    expect(withinCooldown.monitors).toEqual([]);

    // 场景 B：上游恢复后重新建缓存，t+299s 强制刷新进入 degraded，t+301s（冷却窗内跨过 300s）再刷仍回 unavailable
    fake.failKind = null;
    nowMs += 5_000;
    const recovered = await cache.getStatus(true);
    expect(recovered.state).toBe("ok");

    fake.failKind = "timed_out";
    nowMs += 299_000;
    const edgeDegraded = await cache.getStatus(true);
    expect(edgeDegraded.state).toBe("degraded");
    expect(edgeDegraded.cached).toBe(true);

    nowMs += 2_000;
    const crossedStaleInCooldown = await cache.getStatus(true);
    expect(crossedStaleInCooldown.state).toBe("unavailable");
    expect(crossedStaleInCooldown.cached).toBe(false);
    expect(crossedStaleInCooldown.monitors).toEqual([]);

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
