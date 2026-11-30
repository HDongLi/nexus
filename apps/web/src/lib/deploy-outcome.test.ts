import { describe, expect, it } from "vitest";
import type { Release, StepName } from "./deploy.ts";
import {
  FAILED_LABELS,
  FAILED_TITLES,
  SWITCH_BACK_LABELS,
  failureKind,
  lastReleaseLabel,
  releaseOutcome,
  switchBackKind,
  type FailureKind,
} from "./deploy-outcome.ts";

// 一条发布怎么说它的结局（lib/deploy-outcome.ts），表驱动。2026-12-01（T-0063）从 deploy.test.ts 拆出来，跟着源文件分：
// 审查 D-09 之后收场的话从两句改成三句——切换之前（和切换这一步）失败的说「线上没动」，切回了说「已切回上一版」，
// 切换之后失败又没切回才说「没有切回」。同日 T-0064：那一句改用平台记在记录里的 failureKind，多出第四种「没有确认」；
// 字段是空串的老记录才按停在哪一步和有没有切回来推。
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const release = (patch: Partial<Release> = {}): Release => ({
  id: "r-1",
  projectId: "p-1",
  serverId: "s-1",
  serverName: "演示服务器",
  bindingId: "b-1",
  commit: COMMIT,
  trigger: "person",
  status: "succeeded",
  step: "cleanup",
  reason: "",
  switchedBack: false,
  // 缺省是老记录：平台还没记收场是哪一种（T-0062 加的第十五个键）。用字段的用例在下面第二个 describe。
  failureKind: "",
  createdById: "u-1",
  startedAt: "2026-11-30T01:00:00.000Z",
  finishedAt: "2026-11-30T01:00:20.000Z",
  ...patch,
});

/** 按步骤推：失败在哪一步 × 有没有切回 → 哪一种。前三步和切换这一步线上没动；切换之后看切没切回。 */
const INFERRED: readonly [string, StepName, boolean, FailureKind][] = [
  ["取码失败", "fetch", false, "untouched"],
  ["构建失败", "build", false, "untouched"],
  ["迁移失败", "migrate", false, "untouched"],
  ["切换这一步自己失败", "switch", false, "untouched"],
  ["重启失败，切回了", "restart", true, "switched_back"],
  ["健康检查不过，切回了", "health", true, "switched_back"],
  ["重启失败，没切回", "restart", false, "not_switched_back"],
  ["第一次发布健康检查不过，没切回", "health", false, "not_switched_back"],
  // 对账的那一种：平台死在切换那一步、线上其实已换、不健康、回退成了——step 还停在 switch（reconcile.ts 不改 step）。
  ["对账：死在切换那一步而线上已换，回退成了", "switch", true, "switched_back"],
];

describe("收场的话分句（规格 RL-45；2026-12-01 审查 D-09）", () => {
  it.each(INFERRED)("老记录按步骤推：%s → %s", (_name, step, switchedBack, kind) => {
    expect(failureKind({ step, switchedBack, failureKind: "" })).toBe(kind);
  });

  it("前三种的句子一个字没动（T-0064 只加不改）；四种各不相同", () => {
    expect(FAILED_TITLES).toMatchObject({
      untouched: "发布失败，线上没动",
      switched_back: "发布失败，已切回上一版",
      not_switched_back: "发布失败，没有切回",
    });
    expect(FAILED_LABELS).toMatchObject({
      untouched: "线上没动",
      switched_back: "已切回上一版",
      not_switched_back: "没有切回",
    });
    expect(SWITCH_BACK_LABELS).toMatchObject({
      untouched: "没有切换，线上没动",
      switched_back: "已切回上一版",
      not_switched_back: "没有切回",
    });
    for (const table of [FAILED_TITLES, FAILED_LABELS, SWITCH_BACK_LABELS])
      expect(new Set(Object.values(table)).size, Object.keys(table).join("/")).toBe(4);
    for (const title of Object.values(FAILED_TITLES)) expect(title).toMatch(/^发布失败，/u);
    for (const label of Object.values(FAILED_LABELS)) expect(label).not.toContain("失败");
  });

  it("结果条：标题是那一句，原因照转述（平台写的句子，页面不改）", () => {
    const failed = release({ status: "failed", reason: "构建没有成，线上没动：构建没有跑成" });
    expect(releaseOutcome({ ...failed, step: "build", switchedBack: false })).toEqual({
      tone: "fail",
      title: "发布失败，线上没动",
      detail: "构建没有成，线上没动：构建没有跑成",
    });
    expect(
      releaseOutcome({
        ...failed,
        step: "health",
        switchedBack: true,
        reason: "健康检查没有成，已切回上一版",
      }),
    ).toEqual({
      tone: "fail",
      title: "发布失败，已切回上一版",
      detail: "健康检查没有成，已切回上一版",
    });
    expect(
      releaseOutcome({
        ...failed,
        step: "health",
        switchedBack: false,
        reason: "健康检查没有成，而且没能切回上一版：线上可能不可用，需要人上机",
      }),
    ).toEqual({
      tone: "fail",
      title: "发布失败，没有切回",
      detail: "健康检查没有成，而且没能切回上一版：线上可能不可用，需要人上机",
    });
  });

  it("绑定行「上一次发布」：失败是「失败，」加那一句的后半截；被打断说被打断", () => {
    expect(lastReleaseLabel(release({ status: "failed", step: "fetch" }))).toBe("失败，线上没动");
    expect(lastReleaseLabel(release({ status: "failed", step: "switch" }))).toBe("失败，线上没动");
    expect(
      lastReleaseLabel(release({ status: "failed", step: "health", switchedBack: true })),
    ).toBe("失败，已切回上一版");
    expect(lastReleaseLabel(release({ status: "failed", step: "health" }))).toBe("失败，没有切回");
    expect(lastReleaseLabel(release({ status: "interrupted", step: "build" }))).toBe("被打断");
  });

  it("成功、在跑、被打断三句不变", () => {
    expect(releaseOutcome(release())).toEqual({
      tone: "ok",
      title: "发布成功",
      detail: `线上是提交 ${COMMIT.slice(0, 7)}`,
    });
    expect(releaseOutcome(release({ status: "running", step: "switch", finishedAt: "" }))).toEqual({
      tone: "warn",
      title: "正在切换",
      detail: "",
    });
    expect(
      releaseOutcome(release({ status: "interrupted", reason: "平台重启时这次发布被打断了" })),
    ).toEqual({ tone: "neutral", title: "发布被打断", detail: "平台重启时这次发布被打断了" });
    expect(lastReleaseLabel(release())).toBe("成功");
    expect(lastReleaseLabel(release({ status: "running", step: "fetch" }))).toBe("在跑（取码）");
  });
});

describe("收场的那一句用平台记的种类（T-0064；规格 RL-45 勘误的 failureKind）", () => {
  /** 一句的三个落点：结果条标题、绑定行那一句、「切回」那一行。 */
  function sentencesOf(record: Release): [string, string, string | null] {
    const kind = switchBackKind(record);
    return [
      releaseOutcome(record).title,
      lastReleaseLabel(record),
      kind === null ? null : SWITCH_BACK_LABELS[kind],
    ];
  }

  // 四种 × 字段有。step、switchedBack 故意给成按步骤推会得出别的结论的组合：记了什么就是什么。
  const RECORDED: readonly [string, FailureKind, StepName, boolean, string, string, string][] = [
    [
      "线上没动",
      "untouched",
      "health",
      false,
      "发布失败，线上没动",
      "失败，线上没动",
      "没有切换，线上没动",
    ],
    [
      "切回了",
      "switched_back",
      "build",
      false,
      "发布失败，已切回上一版",
      "失败，已切回上一版",
      "已切回上一版",
    ],
    [
      "没切回",
      "not_switched_back",
      "fetch",
      false,
      "发布失败，没有切回",
      "失败，没有切回",
      "没有切回",
    ],
    // 按步骤推正好相反的那一种：平台恰好死在切换那一步、对账时回退没成，step 还是 switch、switchedBack 假。
    [
      "切换结果没有确认",
      "unconfirmed",
      "switch",
      false,
      "发布失败，线上是哪一版没有确认",
      "失败，线上没有确认",
      "没能确认线上是哪一版，也没有切回",
    ],
  ];

  it.each(RECORDED)(
    "字段有（%s）：三处照记录说的，不看停在哪一步",
    (_name, kind, step, switchedBack, title, label, back) => {
      const record = release({ status: "failed", step, switchedBack, failureKind: kind });
      expect(failureKind(record)).toBe(kind);
      expect(sentencesOf(record)).toEqual([title, label, back]);
    },
  );

  // 字段空 × 按步骤推得一样：老记录推出来的那一句，和平台替它记下时说的一字不差。
  it.each(INFERRED)(
    "字段空、老记录按步骤推（%s）：三句和平台记下时的一样",
    (_name, step, switchedBack, kind) => {
      const old = release({ status: "failed", step, switchedBack, failureKind: "" });
      const recorded = release({ status: "failed", step, switchedBack, failureKind: kind });
      expect(failureKind(old)).toBe(kind);
      expect(sentencesOf(old)).toEqual(sentencesOf(recorded));
    },
  );

  it("字段空的老记录说不出「没有确认」：推法里没有那一种，只能照旧按步骤说", () => {
    const wouldBe = [
      ["switch", false],
      ["switch", true],
      ["health", false],
    ] as const;
    for (const [step, switchedBack] of wouldBe) {
      const record = release({ status: "failed", step, switchedBack, failureKind: "" });
      expect(failureKind(record)).not.toBe("unconfirmed");
      expect(releaseOutcome(record).title).not.toContain("没有确认");
    }
  });

  it("被打断的记录：带着 failureKind 时「切回」那一行照它说；没有就不画（老记录）；标题和行里照旧说被打断", () => {
    const cut = release({ status: "interrupted", step: "build", failureKind: "not_switched_back" });
    expect(switchBackKind(cut)).toBe("not_switched_back");
    expect(sentencesOf(cut)[2]).toBe("没有切回");
    const lost = release({ status: "interrupted", step: "switch", failureKind: "unconfirmed" });
    expect(sentencesOf(lost)).toEqual(["发布被打断", "被打断", "没能确认线上是哪一版，也没有切回"]);
    // 老记录：没有字段，停在哪一步都不画这一行。
    expect(switchBackKind(release({ status: "interrupted", step: "build" }))).toBeNull();
    expect(
      switchBackKind(release({ status: "interrupted", step: "switch", switchedBack: true })),
    ).toBeNull();
  });

  it("成功、在跑的记录不画「切回」那一行", () => {
    expect(switchBackKind(release())).toBeNull();
    expect(
      switchBackKind(release({ status: "running", step: "switch", finishedAt: "" })),
    ).toBeNull();
  });
});
