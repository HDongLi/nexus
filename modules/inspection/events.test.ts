import { eventName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  CONFIG_UPDATED,
  INSPECTION_EVENT_NAMES,
  MODEL_FLAGGED,
  MODEL_UNANSWERED,
  SELFTEST_RUN,
  payloadSchemas,
  unansweredReasons,
} from "./events.ts";
import { DEFAULT_TUNING, resolveInspectionDeps } from "./shared.ts";
import { createInspectionModule } from "./index.ts";

/**
 * 四个事件的名字与 payload 形状（规格 IN-28 的形状半边，IN-29 靠严格对象保住）、缺省值表、每条路由都写了访问级别。
 * 不碰数据库：严格对象多一个键、少一个键都当场拦。
 */

const ID = "0123abcd-1111-4222-8333-444444444444";
const OTHER = "87654321-8888-7777-9999-555555555555";

describe("四个事件", () => {
  it("名字都过 eventName，都是三段，都登记了 payload 形状，恰好四个", () => {
    expect(INSPECTION_EVENT_NAMES).toHaveLength(4);
    for (const name of INSPECTION_EVENT_NAMES) {
      expect(eventName.safeParse(name).success, name).toBe(true);
      expect(name.split("."), name).toHaveLength(3);
      expect(payloadSchemas[name], name).toBeDefined();
    }
    expect(Object.keys(payloadSchemas).sort()).toEqual([...INSPECTION_EVENT_NAMES].sort());
  });

  it("配置真变了：actorId 必有；changes 只列真变了的叶子、至少一处；五个叶子都记前后值", () => {
    const check = (payload: unknown): boolean =>
      payloadSchemas[CONFIG_UPDATED]?.safeParse(payload).success ?? false;
    expect(check({ actorId: ID, changes: { threshold: { from: 0.85, to: 0.9 } } })).toBe(true);
    expect(
      check({
        actorId: ID,
        changes: {
          enabled: { from: true, to: false },
          modelEnabled: { from: false, to: true },
          url: { from: "", to: "http://127.0.0.1:1" },
          timeoutMs: { from: 6000, to: 300 },
          threshold: { from: 0.85, to: 0.9 },
        },
      }),
    ).toBe(true);
    expect(check({ actorId: ID, changes: {} })).toBe(false);
    expect(check({ actorId: ID })).toBe(false);
    expect(check({ changes: { threshold: { from: 0.85, to: 0.9 } } })).toBe(false);
    // 多一个键（正文、凭据）当场拦（IN-29）
    expect(check({ actorId: ID, changes: {}, text: "正文" })).toBe(false);
    expect(
      check({ actorId: ID, changes: { threshold: { from: 0.85, to: 0.9 }, credential: "x" } }),
    ).toBe(false);
    expect(check({ actorId: ID, changes: { url: { from: "", to: 1 } } })).toBe(false);
  });

  it("自检：passed、hits、actorId 三个键，恰好；不带样例的正文", () => {
    const check = (payload: unknown): boolean =>
      payloadSchemas[SELFTEST_RUN]?.safeParse(payload).success ?? false;
    expect(check({ passed: true, hits: [{ type: "anthropic-key", count: 1 }], actorId: ID })).toBe(
      true,
    );
    expect(check({ passed: false, hits: [], actorId: ID })).toBe(true);
    expect(check({ passed: true, hits: [], actorId: ID, sample: "样例原文" })).toBe(false);
    expect(check({ passed: true, hits: [{ type: "", count: 1 }], actorId: ID })).toBe(false);
    expect(check({ passed: true, hits: [{ type: "x", count: 0 }], actorId: ID })).toBe(false);
  });

  it("疑似：会话、工程、置信度、那条消息的请求号四个键；没有 actorId；置信度两端含、越界拦", () => {
    const check = (payload: unknown): boolean =>
      payloadSchemas[MODEL_FLAGGED]?.safeParse(payload).success ?? false;
    const base = { sessionId: ID, projectId: OTHER, confidence: 0.9, traceId: "req-1" };
    expect(check(base)).toBe(true);
    expect(check({ ...base, confidence: 1 })).toBe(true);
    expect(check({ ...base, confidence: 0 })).toBe(true);
    expect(check({ ...base, confidence: 1.2 })).toBe(false);
    expect(check({ ...base, actorId: ID })).toBe(false);
    expect(check({ ...base, text: "正文" })).toBe(false);
    const { traceId: _dropped, ...withoutTrace } = base;
    expect(check(withoutTrace)).toBe(false);
  });

  it("没答上：reason 三者之一加 projectId 两个键，恰好（没有 actorId、没有 traceId、没有正文）", () => {
    const check = (payload: unknown): boolean =>
      payloadSchemas[MODEL_UNANSWERED]?.safeParse(payload).success ?? false;
    expect(unansweredReasons).toEqual(["unreachable", "timeout", "bad-answer"]);
    for (const reason of unansweredReasons) {
      expect(check({ reason, projectId: OTHER }), reason).toBe(true);
    }
    expect(check({ reason: "refused", projectId: OTHER })).toBe(false);
    expect(check({ reason: "timeout" })).toBe(false);
    expect(check({ reason: "timeout", projectId: OTHER, traceId: "req-1" })).toBe(false);
    expect(check({ reason: "timeout", projectId: OTHER, text: "正文" })).toBe(false);
  });
});

describe("缺省值（规格的初值和旧值；IN-09「缺省值写在代码里」）", () => {
  it("探活 60 秒一轮、至多 2 秒；没答上的事件 60 秒一条；在途 2、排队 16；6000 码点；回应 64 KiB；关停等 2 秒", () => {
    expect(DEFAULT_TUNING).toEqual({
      probeIntervalMs: 60_000,
      probeTimeoutMs: 2_000,
      unansweredEventMs: 60_000,
      maxInFlight: 2,
      maxQueued: 16,
      reviewMaxCodepoints: 6_000,
      replyMaxBytes: 64 * 1024,
      shutdownWaitMs: 2_000,
      dropWarnMs: 60_000,
    });
  });

  it("tuning 只换给了的那几项；缺省的日志器什么都不记", () => {
    const noop = {
      emit: async () => {
        throw new Error("不该调到");
      },
      list: async () => [],
    };
    const resolved = resolveInspectionDeps({
      db: {} as never,
      eventLog: noop,
      sessions: { appendSystemEntry: async () => ({ kind: "missing" }) },
      tuning: { maxInFlight: 3 },
    });
    expect(resolved.tuning.maxInFlight).toBe(3);
    expect(resolved.tuning.maxQueued).toBe(16);
    expect(resolved.credential).toBeUndefined();
    expect(() => resolved.log.warn({ a: 1 }, "不记")).not.toThrow();
  });
});

describe("三条路由都写了访问级别", () => {
  it("都是 admin，恰好三条", () => {
    const { bindings } = createInspectionModule({
      db: {} as never,
      eventLog: {
        emit: async () => {
          throw new Error("不该调到");
        },
        list: async () => [],
      },
      sessions: { appendSystemEntry: async () => ({ kind: "missing" }) },
    });
    expect(bindings.map((binding) => binding.access)).toEqual(["admin", "admin", "admin"]);
  });
});
