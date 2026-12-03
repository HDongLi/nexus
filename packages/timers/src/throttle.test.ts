import { describe, expect, it } from "vitest";
import type { ThrottleLog } from "./throttle.ts";
import { createLogThrottle, firstLineOf, guarded } from "./throttle.ts";

/**
 * 日志限流与异常隔离（规格 Q-49）：前 3 次每次都记，之后每 10 次记一次，行里带着累计次数；
 * 这条任务下一拍成功了就清掉它的计数。guarded 不往上抛。
 */

const T1 = "00000000-0000-4000-8000-000000000001";
const T2 = "00000000-0000-4000-8000-000000000002";

function collector(): {
  log: ThrottleLog;
  errors: Array<Record<string, unknown> & { message: string }>;
} {
  const errors: Array<Record<string, unknown> & { message: string }> = [];
  return {
    errors,
    log: {
      warn: () => undefined,
      error: (info, message) => {
        errors.push({ ...info, message });
      },
    },
  };
}

describe("限流按「任务编号 + 错误的首行」记次数", () => {
  it("前 3 次每次都记，之后第 13、23 次记，别的不记；累计次数带在行里", () => {
    const throttle = createLogThrottle();
    const err = new Error("仓储读不出来\n第二行不算键");
    const logged: number[] = [];
    for (let count = 1; count <= 25; count += 1) {
      const decision = throttle.record(T1, err);
      if (decision.log) logged.push(decision.count);
      expect(decision.count).toBe(count);
    }
    expect(logged).toEqual([1, 2, 3, 13, 23]);
  });

  it("不同的任务、不同的首行各记各的；成功了就清掉这条任务的计数", () => {
    const throttle = createLogThrottle();
    throttle.record(T1, new Error("甲"));
    throttle.record(T1, new Error("乙"));
    throttle.record(T2, new Error("甲"));
    expect(throttle.record(T1, new Error("甲")).count).toBe(2);
    expect(throttle.record(T2, new Error("甲")).count).toBe(2);
    throttle.clear(T1);
    expect(throttle.record(T1, new Error("甲")).count).toBe(1);
    expect(throttle.record(T1, new Error("乙")).count).toBe(1);
    // 别的任务的计数不受影响。
    expect(throttle.record(T2, new Error("甲")).count).toBe(3);
  });

  it("错误的首行：多行报错只认第一行；不是 Error 的按字符串", () => {
    expect(firstLineOf(new Error("第一行\n第二行"))).toBe("第一行");
    expect(firstLineOf("就是一句")).toBe("就是一句");
    expect(firstLineOf({ code: "X" })).toBe("[object Object]");
  });
});

describe("guarded：一条任务的一步包一层", () => {
  it("成了回结果、清计数；抛了只记日志、回 undefined，不往上抛；日志带任务编号和这一拍的标识", async () => {
    const { log, errors } = collector();
    const throttle = createLogThrottle();
    throttle.record(T1, new Error("老错误"));
    const value = await guarded(
      log,
      throttle,
      { taskId: T1, tickId: "tick-1", step: "settle" },
      async () => 42,
    );
    expect(value).toBe(42);
    expect(throttle.record(T1, new Error("老错误")).count).toBe(1);

    const failed = await guarded(
      log,
      throttle,
      { taskId: T1, tickId: "tick-1", step: "settle" },
      async () => {
        throw new Error("这一步炸了");
      },
    );
    expect(failed).toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ taskId: T1, tickId: "tick-1", step: "settle", count: 1 });
    expect(String(errors[0]?.err)).toContain("这一步炸了");
  });
});
