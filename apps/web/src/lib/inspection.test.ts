import { describe, expect, it } from "vitest";
import {
  CREDENTIAL_HINT,
  SELFTEST_PASSED_TITLE,
  gateBadge,
  lastUnansweredText,
  modelInfo,
  projectLabel,
  recordInfo,
  selftestView,
  thresholdText,
  unansweredReasonText,
  type InspectionConfig,
  type InspectionModelConfig,
  type InspectionModelStatus,
  type InspectionRecord,
  type InspectionStatus,
  type Selftest,
  type SelftestSample,
} from "./inspection.ts";
import type { Project } from "./projects.ts";
import { formatLocalTime } from "./time.ts";

// 状态行、最近的记录、自检结果的纯函数（设计 12「页面」）。配置那一块（小表单、400 的翻译）的表在 inspection-form.test.ts：
// 两份分开是为了 400 行上限（铁律 8，2026-12-03 T-0096）。

const AT = "2026-12-03T08:30:00.000Z";
const at = (): string => formatLocalTime(AT);

const config = (patch: Partial<InspectionModelConfig> = {}): InspectionModelConfig => ({
  enabled: false,
  url: "",
  timeoutMs: 6000,
  threshold: 0.85,
  ...patch,
});

const model = (patch: Partial<InspectionModelStatus> = {}): InspectionModelStatus => ({
  credentialSet: true,
  alive: "unknown",
  aliveCheckedAt: "",
  backend: "",
  lastUnanswered: null,
  ...patch,
});

const selftest = (patch: Partial<Selftest> = {}): Selftest => ({
  passed: true,
  gateEnabled: true,
  samples: [
    { tag: "credential", changed: true, hits: [{ type: "anthropic-key", count: 1 }], text: "x" },
    { tag: "discussion", changed: false, hits: [], text: "这个 password 字段是不是格式错了？" },
  ],
  ...patch,
});

const full = (patch: Partial<InspectionConfig> = {}): InspectionConfig => ({
  enabled: true,
  model: config({ enabled: true, url: "http://127.0.0.1:4265" }),
  ...patch,
});

describe("闸的徽章（设计 12 状态行）", () => {
  it("开着是成功色，关着是警示色；词里带上「闸」", () => {
    expect(gateBadge(true)).toEqual({ tone: "ok", label: "闸：开" });
    expect(gateBadge(false)).toEqual({ tone: "warn", label: "闸：关" });
  });
});

describe("模型层的徽章和补充那一句：照六行表的次序判第一个成立的（IN-32）", () => {
  it.each([
    [
      "没开：就算上次探活是在线也说没开",
      config(),
      model({ alive: "up", aliveCheckedAt: AT }),
      { tone: "neutral", label: "没开", note: "模型层没开：规则层照常工作。" },
    ],
    [
      "没配地址：不因为探活是离线就说离线",
      config({ enabled: true }),
      model({ alive: "down", aliveCheckedAt: AT }),
      { tone: "warn", label: "没配地址", note: "填上模型层的地址才会探。" },
    ],
    [
      "没配凭据：如实说没配，不显示成离线",
      config({ enabled: true, url: "http://127.0.0.1:4265" }),
      model({ credentialSet: false, alive: "down", aliveCheckedAt: AT }),
      { tone: "warn", label: "没配凭据", note: `${CREDENTIAL_HINT}，配好了才会探。` },
    ],
    [
      "在线：带上次探活的时刻，自报了引擎名就接上",
      config({ enabled: true, url: "http://127.0.0.1:4265" }),
      model({ alive: "up", aliveCheckedAt: AT, backend: "fake-engine" }),
      { tone: "ok", label: "在线", note: `上次探活 ${at()}，自报 fake-engine` },
    ],
    [
      "在线但没自报引擎名：只说时刻",
      config({ enabled: true, url: "http://127.0.0.1:4265" }),
      model({ alive: "up", aliveCheckedAt: AT }),
      { tone: "ok", label: "在线", note: `上次探活 ${at()}` },
    ],
    [
      "离线：带上次探活的时刻",
      config({ enabled: true, url: "http://127.0.0.1:4265" }),
      model({ alive: "down", aliveCheckedAt: AT, backend: "" }),
      { tone: "fail", label: "离线", note: `上次探活 ${at()}` },
    ],
    [
      "还没探、从没探过：没有补充的一句",
      config({ enabled: true, url: "http://127.0.0.1:4265" }),
      model(),
      { tone: "neutral", label: "还没探", note: "" },
    ],
    [
      "还没探、探过：带上次探活的时刻",
      config({ enabled: true, url: "http://127.0.0.1:4265" }),
      model({ aliveCheckedAt: AT }),
      { tone: "neutral", label: "还没探", note: `上次探活 ${at()}` },
    ],
  ] as const)("：%s", (_name, modelConfig, modelStatus, expected) => {
    expect(modelInfo(modelConfig, modelStatus)).toEqual(expected);
  });
});

describe("最近一次没答上", () => {
  it("三种原因各一句人话", () => {
    expect(unansweredReasonText("unreachable")).toBe("连不上模型层");
    expect(unansweredReasonText("timeout")).toBe("等模型层超时");
    expect(unansweredReasonText("bad-answer")).toBe("模型层的回答不是合法的答案");
  });

  it("没有就说没有；有就说时刻和原因", () => {
    expect(lastUnansweredText(null)).toBe("最近没有没答上的");
    expect(lastUnansweredText({ at: AT, reason: "unreachable" })).toBe(
      `最近一次没答上：${at()}（连不上模型层）`,
    );
  });
});

describe("疑似线", () => {
  it("数值照实说，0.85 不添尾零", () => {
    expect(thresholdText(0.85)).toBe("疑似线 0.85");
    expect(thresholdText(0.9)).toBe("疑似线 0.9");
  });
});

describe("四种记录各一个样子（IN-17），都不带正文", () => {
  const projectId = "9e2f6a10-1111-4111-8111-111111111111";

  it("命中：中性色，方向加「类型×次数」", () => {
    const record: InspectionRecord = {
      at: AT,
      kind: "redaction",
      detail: {
        sessionId: "9e2f6a10-2222-4222-8222-222222222222",
        projectId,
        direction: "in",
        hits: [
          { type: "github-token", count: 2 },
          { type: "named-secret", count: 1 },
        ],
      },
    };
    expect(recordInfo(record)).toEqual({
      tone: "neutral",
      label: "命中",
      text: "发给代理 · github-token×2，named-secret×1",
    });
    const outbound: InspectionRecord = {
      ...record,
      detail: { ...record.detail, direction: "out" },
    };
    expect(recordInfo(outbound).text).toBe("代理交回 · github-token×2，named-secret×1");
  });

  it("疑似：警示色，置信取整到百分之几、向下取整（和系统条目同一个数）", () => {
    const record: InspectionRecord = {
      at: AT,
      kind: "flagged",
      detail: { sessionId: "x", projectId, confidence: 0.9 },
    };
    expect(recordInfo(record)).toEqual({ tone: "warn", label: "疑似", text: "置信 90%" });
    expect(recordInfo({ ...record, detail: { ...record.detail, confidence: 0.856 } }).text).toBe(
      "置信 85%",
    );
  });

  it("没答上：失败色，原因的人话", () => {
    const record: InspectionRecord = { at: AT, kind: "unanswered", detail: { reason: "timeout" } };
    expect(recordInfo(record)).toEqual({
      tone: "fail",
      label: "没答上",
      text: "等模型层超时",
    });
  });

  it("自检：中性色、标出来，通过没通过各一句", () => {
    const record: InspectionRecord = { at: AT, kind: "selftest", detail: { passed: true } };
    expect(recordInfo(record)).toEqual({ tone: "neutral", label: "自检", text: "自检通过" });
    expect(recordInfo({ ...record, detail: { passed: false } }).text).toBe("自检没通过");
  });
});

describe("记录里的工程名", () => {
  const id = "9e2f6a10-3333-4333-8333-333333333333";
  const projects: Project[] = [
    {
      id,
      slug: "demo",
      displayName: "演示工程",
      avatar: "",
      createdAt: AT,
      updatedAt: AT,
    } as Project,
  ];

  it("清单里对得上就用显示名；显示名空着用短名", () => {
    expect(projectLabel(id, projects)).toBe("演示工程");
    expect(projectLabel(id, [{ ...projects[0]!, displayName: "" } as Project])).toBe("demo");
  });

  it("对不上、或者清单还没到：显示编号的前八位", () => {
    expect(projectLabel("9e2f6a10-4444-4344-8444-444444444444", projects)).toBe("9e2f6a10");
    expect(projectLabel(id, undefined)).toBe("9e2f6a10");
  });
});

describe("自检结果怎么说（IN-18、IN-19）", () => {
  const credentialFailed: SelftestSample = {
    tag: "credential",
    changed: false,
    hits: [],
    text: "原样",
  };
  const discussionFailed: SelftestSample = {
    tag: "discussion",
    changed: true,
    hits: [{ type: "named-secret", count: 1 }],
    text: "改了",
  };
  const ok = selftest().samples;

  it("通过是一句成功提示", () => {
    expect(selftestView(selftest())).toEqual({
      tone: "success",
      title: SELFTEST_PASSED_TITLE,
      lines: [],
    });
  });

  it("闸关着时另起一句，结果本身照旧", () => {
    expect(selftestView(selftest({ gateEnabled: false }))).toEqual({
      tone: "success",
      title: SELFTEST_PASSED_TITLE,
      lines: ["闸现在关着：自检验的是规则层本身，这个结果不受影响。"],
    });
  });

  it("没通过：说清是哪一条不对，两条都不对就都说", () => {
    expect(selftestView(selftest({ passed: false, samples: [credentialFailed, ok[1]!] }))).toEqual({
      tone: "error",
      title: "自检没通过",
      lines: ["带假密钥的那一条没有被脱敏"],
    });
    expect(selftestView(selftest({ passed: false, samples: [ok[0]!, discussionFailed] }))).toEqual({
      tone: "error",
      title: "自检没通过",
      lines: ["正常的配置讨论被误判了"],
    });
    expect(
      selftestView(
        selftest({
          passed: false,
          gateEnabled: false,
          samples: [credentialFailed, discussionFailed],
        }),
      ),
    ).toEqual({
      tone: "error",
      title: "自检没通过",
      lines: [
        "带假密钥的那一条没有被脱敏",
        "正常的配置讨论被误判了",
        "闸现在关着：自检验的是规则层本身，这个结果不受影响。",
      ],
    });
  });

  it("样例按 tag 认，不靠位次；缺了那一条也算那一条不对", () => {
    expect(selftestView(selftest({ samples: [ok[1]!, ok[0]!] })).tone).toBe("success");
    expect(selftestView(selftest({ passed: false, samples: [ok[0]!] })).lines).toEqual([
      "正常的配置讨论被误判了",
    ]);
  });
});

describe("状态行的四样凑在一起", () => {
  it("闸、模型层、疑似线、最近一次没答上都从状态里取", () => {
    const status: InspectionStatus = {
      config: full(),
      model: model({ alive: "up", aliveCheckedAt: AT, backend: "fake-engine" }),
      recent: [],
    };
    expect(gateBadge(status.config.enabled).label).toBe("闸：开");
    expect(modelInfo(status.config.model, status.model).label).toBe("在线");
    expect(thresholdText(status.config.model.threshold)).toBe("疑似线 0.85");
    expect(lastUnansweredText(status.model.lastUnanswered)).toBe("最近没有没答上的");
  });
});
