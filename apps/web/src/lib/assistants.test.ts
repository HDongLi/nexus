import { describe, expect, it } from "vitest";
import {
  OPENHANDS_UNAVAILABLE_HINT,
  UNAVAILABLE_HINT,
  adapterLabel,
  assistantLetter,
  availabilityInfo,
  formatLatency,
  probeInfo,
  removeArmedText,
  unavailableHint,
  upsertAssistant,
  withDefault,
  type AssistantConfig,
} from "./assistants.ts";

const config = (patch: Partial<AssistantConfig> = {}): AssistantConfig => ({
  id: "fake",
  name: "假助手",
  adapter: "ndjson",
  command: ["node", "fake-assistant.ts"],
  env: {},
  envNames: [],
  model: "",
  effort: "",
  resume: true,
  isDefault: false,
  available: true,
  createdAt: "2026-12-02T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
  ...patch,
});

describe("助手清单的展示逻辑（设计 04b + T-0114 OpenHands）", () => {
  it("头像字是名字的第一个字，按码点取", () => {
    expect(assistantLetter("演示助手")).toBe("演");
    expect(assistantLetter("𝒜 助手")).toBe("𝒜");
    expect(assistantLetter("")).toBe("?");
  });

  it("三种助手种类的展示名", () => {
    expect(adapterLabel("claude-code")).toBe("Claude Code");
    expect(adapterLabel("openhands")).toBe("OpenHands");
    expect(adapterLabel("ndjson")).toBe("通用线协议");
  });

  it("能不能用的徽章与不可用提示区分命令型与常驻 OpenHands", () => {
    expect(availabilityInfo(true)).toEqual({ tone: "ok", label: "找得到命令" });
    expect(availabilityInfo(false)).toEqual({ tone: "fail", label: "找不到命令" });
    expect(availabilityInfo(true, "openhands")).toEqual({ tone: "ok", label: "服务在线" });
    expect(availabilityInfo(false, "openhands")).toEqual({ tone: "fail", label: "服务未就绪" });
    expect(unavailableHint("ndjson")).toBe(UNAVAILABLE_HINT);
    expect(unavailableHint("openhands")).toBe(OPENHANDS_UNAVAILABLE_HINT);
  });

  it("试一下的结果翻成一句：通是成功提示，带秒数和回话；不通是服务器那句原因", () => {
    const ok = probeInfo({ ok: true, latencyMs: 1300, reply: "好" });
    expect(ok.tone).toBe("success");
    expect(ok.title).toBe("通了");
    expect(ok.detail).toBe("用了 1.3 秒，回了：好");
    const failed = probeInfo({ ok: false, reason: "30 秒内没有就绪：找不到命令，或者起不来" });
    expect(failed).toEqual({
      tone: "error",
      title: "不通",
      detail: "30 秒内没有就绪：找不到命令，或者起不来",
    });
  });

  it("用时：毫秒翻成秒，留一位小数；不是数就照 0 说", () => {
    expect(formatLatency(0)).toBe("0 秒");
    expect(formatLatency(140)).toBe("0.1 秒");
    expect(formatLatency(30_000)).toBe("30 秒");
    expect(formatLatency(Number.NaN)).toBe("0 秒");
  });

  it("移除的确认态：后果那一句常显", () => {
    expect(removeArmedText()).toContain("移除后新会话不能再选它");
    expect(removeArmedText()).toContain("对话记录都还在");
  });

  it("清单缓存更新与单默认徽章切换", () => {
    const a = config({ id: "a", name: "甲", isDefault: true });
    const b = config({ id: "b", name: "乙" });
    const renamed = config({ id: "a", name: "改过的甲", isDefault: true });
    expect(upsertAssistant([a, b], renamed)).toEqual([renamed, b]);
    const c = config({ id: "c", name: "丙" });
    expect(upsertAssistant([a, b], c)).toEqual([a, b, c]);
    const next = withDefault([a, b, c], "b");
    expect(next.map((item) => item.isDefault)).toEqual([false, true, false]);
    expect(next[2]).toBe(c);
    expect(withDefault([a, b], "zzz")).toEqual([a, b]);
  });
});
