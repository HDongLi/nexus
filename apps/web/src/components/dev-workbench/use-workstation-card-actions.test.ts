import { describe, expect, it } from "vitest";
import { shouldResumeTaskOnReply } from "./use-workstation-card-actions.ts";

describe("shouldResumeTaskOnReply（2026-12-10 审查 #190 回执与队列异相竞态保护）", () => {
  it("无关联队列任务时不调 resume", () => {
    expect(
      shouldResumeTaskOnReply(undefined, {
        status: "blocked",
        asks: [{ title: "选择方案", options: ["方案甲", "方案乙"], key: "choice" }],
      }),
    ).toBe(false);
  });

  it("队列任务已处于 waiting 时始终串调 resume", () => {
    expect(shouldResumeTaskOnReply({ status: "waiting" }, null)).toBe(true);
    expect(shouldResumeTaskOnReply({ status: "waiting" }, { status: "done", asks: [] })).toBe(true);
  });

  it("回执轮询先于队列轮询拿到 blocked 或 asks 回执、本地 task 仍为 running 快照时同样串调 resume", () => {
    expect(shouldResumeTaskOnReply({ status: "running" }, { status: "blocked", asks: [] })).toBe(
      true,
    );
    expect(
      shouldResumeTaskOnReply(
        { status: "running" },
        {
          status: "done",
          asks: [{ title: "选择方案", options: ["方案甲", "方案乙"], key: "choice" }],
        },
      ),
    ).toBe(true);
  });

  it("普通 running（无受阻/待确认回执）或已收场任务不调 resume", () => {
    expect(shouldResumeTaskOnReply({ status: "running" }, null)).toBe(false);
    expect(shouldResumeTaskOnReply({ status: "running" }, { status: "done", asks: [] })).toBe(
      false,
    );
    expect(shouldResumeTaskOnReply({ status: "done" }, { status: "blocked", asks: [] })).toBe(
      false,
    );
    expect(shouldResumeTaskOnReply({ status: "failed" }, { status: "blocked", asks: [] })).toBe(
      false,
    );
    expect(shouldResumeTaskOnReply({ status: "queued" }, { status: "blocked", asks: [] })).toBe(
      false,
    );
  });
});
