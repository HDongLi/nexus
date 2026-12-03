import { describe, expect, it } from "vitest";
import { dispatchText, PLATFORM_PROMPT, resumeText, RESUME_PROMPT } from "./prompts.ts";

/**
 * 两段文本的规则（规格 Q-17、Q-18、Q-41）：平台的说明在前、任务说明原样在后；说明说清四件事，
 * 不含凭据的值和服务器路径，含「不推送」。
 */

describe("平台的说明（规格 Q-18）", () => {
  it("四件事都说到了：在任务沙盒里、不推送不变基不动默认分支、交回执、受阻写 asks", () => {
    expect(PLATFORM_PROMPT).toContain("任务沙盒");
    expect(PLATFORM_PROMPT).toContain("不推送");
    expect(PLATFORM_PROMPT).toContain("不变基");
    expect(PLATFORM_PROMPT).toContain("不动默认分支");
    expect(PLATFORM_PROMPT).toContain("NEXUS_API_BASE");
    expect(PLATFORM_PROMPT).toContain("/api/v1/receipts");
    expect(PLATFORM_PROMPT).toContain("NEXUS_SESSION_CREDENTIAL");
    expect(PLATFORM_PROMPT).toContain("done");
    expect(PLATFORM_PROMPT).toContain("blocked");
    expect(PLATFORM_PROMPT).toContain("failed");
    expect(PLATFORM_PROMPT).toContain("asks");
  });

  it("不含凭据的值：Bearer 后面跟的是占位的说明，不是一串像凭据的东西；也没有环境变量以外的秘密", () => {
    expect(PLATFORM_PROMPT).toContain("Bearer <环境变量 NEXUS_SESSION_CREDENTIAL 的值>");
    expect(PLATFORM_PROMPT).not.toMatch(/Bearer\s+[A-Za-z0-9_-]{16,}/);
    expect(PLATFORM_PROMPT).not.toMatch(
      /sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}/,
    );
  });

  it("不含服务器路径：没有盘符、没有绝对路径、没有配置项的名字", () => {
    expect(PLATFORM_PROMPT).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(PLATFORM_PROMPT).not.toMatch(/(?<![\w/])\/(?:home|srv|tmp|var|Users|root|opt|data)\//);
    expect(PLATFORM_PROMPT).not.toContain("PROJECTS_ROOT");
    expect(PLATFORM_PROMPT).not.toContain("DATA_DIR");
  });

  it("不含假助手的暗号：说明拼在任务说明前面，不能把没带暗号的任务也变成任务指令", () => {
    for (const signal of ["FAKE_COMMIT", "FAKE_BLOCKED", "FAKE_FAILED", "FAKE_ASK"]) {
      expect(PLATFORM_PROMPT).not.toContain(signal);
      expect(RESUME_PROMPT).not.toContain(signal);
    }
  });

  it("给真助手用的三句（2026-12-02 T-0068，设计 04b 待裁点 7）：用你手里的工具发、回 201 才算交上、不贴凭据的值", () => {
    expect(PLATFORM_PROMPT).toContain("用你手里的工具直接发这个请求");
    expect(PLATFORM_PROMPT).toContain("回 201 才算交上");
    expect(PLATFORM_PROMPT).toContain("回了 4xx 就按返回里的原因改了再交一次");
    expect(PLATFORM_PROMPT).toContain("不要在答复里贴凭据的值");
    // 三句说的是回执那条路由，不新开一条路、不带新的地址。
    expect(PLATFORM_PROMPT.match(/\/api\/v1\/[a-z]+/g)).toEqual(["/api/v1/receipts"]);
    // 加了三句，四件事和「没有凭据的值」照样成立（上面几条断言在同一个常量上）。
    expect(RESUME_PROMPT).not.toContain("201");
  });
});

describe("两段怎么拼（规格 Q-17、Q-41）", () => {
  it("派发：平台的说明在前、空行、任务说明原样在后", () => {
    expect(dispatchText("修一下登录页")).toBe(`${PLATFORM_PROMPT}\n\n修一下登录页`);
  });

  it("继续：中断的说明在前、空行、任务说明在后", () => {
    expect(resumeText("修一下登录页")).toBe(`${RESUME_PROMPT}\n\n修一下登录页`);
    expect(RESUME_PROMPT).toContain("上次中断了");
    expect(RESUME_PROMPT).toContain("当前分支");
  });
});
