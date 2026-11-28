import { describe, expect, it } from "vitest";
import { eventName } from "@nexus/contracts";
import { payloadSchemas } from "./events.ts";

/**
 * 事件表（规格 A-67 的表）的形状闸：十个名字都过 eventName（A-67 的单元验收），
 * payload 都是 strictObject——多一个键当场抛，A-68（事件不带正文、不带路径、不带凭据）靠这道闸保住。
 */

const TEN_EVENTS = [
  "sessions.session.created",
  "sessions.session.started",
  "sessions.session.stopped",
  "sessions.message.sent",
  "sessions.message.redacted",
  "sessions.sandbox.created",
  "sessions.sandbox.merged",
  "sessions.sandbox.conflicted",
  "sessions.sandbox.discarded",
  "sessions.receipt.recorded",
];

describe("十个事件的名字都过 eventName（A-67）", () => {
  it("全是三段，模块名是 sessions", () => {
    for (const name of TEN_EVENTS) {
      expect(eventName.safeParse(name).success, name).toBe(true);
    }
    expect(Object.keys(payloadSchemas).sort()).toEqual([...TEN_EVENTS].sort());
  });
});

describe("payload 的形状闸（A-68 的那道闸）", () => {
  it("多一个键不过", () => {
    const check = payloadSchemas["sessions.message.sent"];
    expect(
      check?.safeParse({
        sessionId: "00000000-0000-4000-8000-000000000001",
        seq: 1,
        actorId: "00000000-0000-4000-8000-000000000002",
        attachmentCount: 0,
        redacted: false,
      }).success,
    ).toBe(true);
    // 多带一段正文：当场过不去（A-68）。
    expect(
      check?.safeParse({
        sessionId: "00000000-0000-4000-8000-000000000001",
        seq: 1,
        actorId: "00000000-0000-4000-8000-000000000002",
        attachmentCount: 0,
        redacted: false,
        text: "不该在",
      }).success,
    ).toBe(false);
  });

  it("redacted 的 hits 只有类型和次数，没有命中的原文", () => {
    const check = payloadSchemas["sessions.message.redacted"];
    expect(
      check?.safeParse({
        sessionId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        direction: "in",
        hits: [{ type: "github-token", count: 2, matched: "ghp_xxx" }],
      }).success,
    ).toBe(false);
    expect(
      check?.safeParse({
        sessionId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        direction: "out",
        hits: [{ type: "github-token", count: 1 }],
      }).success,
    ).toBe(true);
  });

  it("stopped 的 actorId 可选；started 的 cause 三个值", () => {
    const stopped = payloadSchemas["sessions.session.stopped"];
    const base = {
      sessionId: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000002",
      reason: "exited",
      exitCode: 7,
    };
    expect(stopped?.safeParse(base).success).toBe(true);
    expect(
      stopped?.safeParse({ ...base, actorId: "00000000-0000-4000-8000-000000000003" }).success,
    ).toBe(true);
    expect(stopped?.safeParse({ ...base, reason: "person" }).success).toBe(true);
    const started = payloadSchemas["sessions.session.started"];
    for (const cause of ["person", "message", "sandbox_conflict"]) {
      expect(
        started?.safeParse({
          sessionId: "00000000-0000-4000-8000-000000000001",
          projectId: "00000000-0000-4000-8000-000000000002",
          kind: "chat",
          actorId: "00000000-0000-4000-8000-000000000003",
          cause,
        }).success,
        cause,
      ).toBe(true);
    }
  });

  it("receipt.recorded 的沙盒编号可为空", () => {
    const check = payloadSchemas["sessions.receipt.recorded"];
    expect(
      check?.safeParse({
        receiptSeq: 1,
        sessionId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        sandboxId: null,
        audience: "user",
        status: "done",
        asksCount: 0,
        emitsCount: 0,
      }).success,
    ).toBe(true);
  });
});
