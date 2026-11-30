import { describe, expect, it } from "vitest";
import type { Release, StepName } from "./deploy.ts";
import {
  FAILED_LABELS,
  FAILED_TITLES,
  SWITCH_BACK_LABELS,
  failureKind,
  lastReleaseLabel,
  releaseOutcome,
  type FailureKind,
} from "./deploy-outcome.ts";

// 一条发布怎么说它的结局（lib/deploy-outcome.ts），表驱动。2026-12-01（T-0063）从 deploy.test.ts 拆出来，跟着源文件分：
// 审查 D-09 之后收场的话从两句改成三句——切换之前（和切换这一步）失败的说「线上没动」，切回了说「已切回上一版」，
// 切换之后失败又没切回才说「没有切回」。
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
  // 这条之前的老记录：平台还没记收场是哪一种（T-0062 加的第十五个键；用字段的用例见 T-0064）。
  failureKind: "",
  createdById: "u-1",
  startedAt: "2026-11-30T01:00:00.000Z",
  finishedAt: "2026-11-30T01:00:20.000Z",
  ...patch,
});

describe("收场的话分三句（规格 RL-45；2026-12-01 审查 D-09）", () => {
  // 失败在哪一步 × 有没有切回 → 哪一句。前三步和切换这一步：线上没动；切换之后看切没切回。
  const CASES: readonly [string, StepName, boolean, FailureKind][] = [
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

  it.each(CASES)("%s → %s", (_name, step, switchedBack, kind) => {
    expect(failureKind({ step, switchedBack })).toBe(kind);
  });

  it("三句各不相同；标题都带「发布失败，」，行里的和详情里「切回」那一行各说各的", () => {
    for (const table of [FAILED_TITLES, FAILED_LABELS, SWITCH_BACK_LABELS]) {
      const sentences = Object.values(table);
      expect(new Set(sentences).size, Object.keys(table).join("/")).toBe(3);
    }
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
    // 详情里「切回」那一行同一套。
    expect(SWITCH_BACK_LABELS[failureKind(release({ status: "failed", step: "fetch" }))]).toBe(
      "没有切换，线上没动",
    );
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
