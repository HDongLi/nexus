import { describe, expect, it } from "vitest";
import { parseKumaPayload } from "./kuma-client.ts";
import {
  mapKumaStatus,
  normalizeMonitorTimestamp,
  sanitizeMonitorText,
  UptimeMonitorError,
} from "./uptime-monitor.ts";

describe("Uptime-Kuma 状态页解析与脱敏规范化（规格 DR-15）", () => {
  it("按组顺序提取监控项、取最新心跳并计算汇总", () => {
    const snapshot = parseKumaPayload(
      {
        publicGroupList: [
          {
            name: "核心\u0007应用",
            monitorList: [
              { id: 10, name: "门户\n主站" },
              { id: 11, name: "审批服务" },
            ],
          },
          {
            name: "外部依赖",
            monitorList: [
              { id: 12, name: "对象存储" },
              { id: 13, name: "维护项" },
              { id: 14, name: "无心跳项" },
            ],
          },
        ],
      },
      {
        heartbeatList: {
          "10": [
            { status: 0, ping: 100, time: "2026-12-07 09:00:00.000" },
            { status: 1, ping: 12.6, time: "2026-12-07 10:00:00.000" },
          ],
          "11": [{ status: 0, ping: -5, time: "invalid-time" }],
          "12": [{ status: 2, ping: 0, time: "2026-12-07T10:05:00.000Z" }],
          "13": [{ status: 3, ping: null, time: "" }],
        },
        uptimeList: {
          "10_24": 0.99984,
          "11_24": 0.5,
          "12_24": 1.5, // 超出 0..1 合法范围，归为 null
        },
      },
    );

    expect(snapshot.monitors).toEqual([
      {
        id: "10",
        name: "门户主站",
        group: "核心应用",
        status: "up",
        uptime24h: 99.98,
        pingMs: 13,
        checkedAt: "2026-12-07T10:00:00.000Z",
      },
      {
        id: "11",
        name: "审批服务",
        group: "核心应用",
        status: "down",
        uptime24h: 50,
        pingMs: null,
        checkedAt: "",
      },
      {
        id: "12",
        name: "对象存储",
        group: "外部依赖",
        status: "pending",
        uptime24h: null,
        pingMs: 0,
        checkedAt: "2026-12-07T10:05:00.000Z",
      },
      {
        id: "13",
        name: "维护项",
        group: "外部依赖",
        status: "maintenance",
        uptime24h: null,
        pingMs: null,
        checkedAt: "",
      },
      {
        id: "14",
        name: "无心跳项",
        group: "外部依赖",
        status: "unknown",
        uptime24h: null,
        pingMs: null,
        checkedAt: "",
      },
    ]);
    expect(snapshot.summary).toEqual({ total: 5, up: 1, down: 1, degraded: 3 });
  });

  it("畸形状态页结构抛 UptimeMonitorError('bad_response')", () => {
    expect(() => parseKumaPayload(null, {})).toThrow(UptimeMonitorError);
    expect(() => parseKumaPayload({ publicGroupList: "bad" }, {})).toThrow(UptimeMonitorError);
  });

  it("文本清理剔除控制字符并截断 120 码点；时间戳与状态码容错", () => {
    expect(Array.from(sanitizeMonitorText("a".repeat(200))).length).toBe(120);
    expect(sanitizeMonitorText("\u0000\u001f  ", "fallback")).toBe("fallback");
    expect(normalizeMonitorTimestamp("2026-12-07 04:33:00")).toBe("2026-12-07T04:33:00.000Z");
    expect(normalizeMonitorTimestamp("not-a-date")).toBe("");
    expect(mapKumaStatus(99)).toBe("unknown");
  });
});
