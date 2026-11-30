import {
  STEP_LABELS,
  shortReleaseCommit,
  type Release,
  type StepName,
  type Tone,
} from "./deploy.ts";

/**
 * 一条发布怎么说它的结局（设计 06b「页面」；规格 RL-45、RL-52、RL-66）：进度区收场后的结果条、绑定行「上一次发布的结果」、
 * 详情里「切回」那一行共用。都是纯函数，单元测试表驱动（deploy.test.ts）。
 * 2026-12-01（T-0063，审查 D-09）从 deploy.ts 拆出来：收场的话分三句之后那个文件过了 400 行。
 */

/**
 * 失败的那一句按失败在哪一步分三种（规格 RL-45 的三句，同后端 sentences.ts；2026-12-01 审查 D-09 之后页面不再只分两句）：
 *   - untouched：切换之前（取码、构建、迁移）和切换这一步本身失败——线上没动，最让人放心的一种，不该说得像出了事；
 *   - switched_back：切换之后失败，自动回退成了；
 *   - not_switched_back：切换之后失败，没能切回（第一次发布，或者回退也没成）——最重的一句。
 * 记录的 step 和 switchedBack 够判。switchedBack 是真的先认它：对账时平台死在切换那一步、线上其实已换、回退成了的
 * 记录，step 还停在 switch。
 */
export type FailureKind = "untouched" | "switched_back" | "not_switched_back";
const BEFORE_OR_AT_SWITCH: readonly StepName[] = ["fetch", "build", "migrate", "switch"];
export function failureKind(release: Pick<Release, "step" | "switchedBack">): FailureKind {
  if (release.switchedBack) return "switched_back";
  return BEFORE_OR_AT_SWITCH.includes(release.step) ? "untouched" : "not_switched_back";
}
/** 结果条的标题（进度区）。 */
export const FAILED_TITLES: Record<FailureKind, string> = {
  untouched: "发布失败，线上没动",
  switched_back: "发布失败，已切回上一版",
  not_switched_back: "发布失败，没有切回",
};
/** 绑定行「上一次发布」那一句的后半截（前面接「失败，」）。 */
export const FAILED_LABELS: Record<FailureKind, string> = {
  untouched: "线上没动",
  switched_back: "已切回上一版",
  not_switched_back: "没有切回",
};
/** 详情里「切回」那一行：切换之前就失败的那次没有「切回」这回事，照实说。 */
export const SWITCH_BACK_LABELS: Record<FailureKind, string> = {
  untouched: "没有切换，线上没动",
  switched_back: "已切回上一版",
  not_switched_back: "没有切回",
};

/**
 * 一条发布收场（或走到一半）的结果给人看：成功是一句绿的话加发成的提交；失败是原因加三种收场里那一句
 * （failureKind；规格 RL-45、RL-66）；被打断带平台写的原因（规格 RL-52）。进度区收场后和绑定行「上一次发布的结果」共用。
 */
export interface ReleaseOutcome {
  tone: Tone;
  title: string;
  detail: string;
}
export function releaseOutcome(
  release: Pick<Release, "status" | "step" | "reason" | "switchedBack" | "commit">,
): ReleaseOutcome {
  switch (release.status) {
    case "running":
      return { tone: "warn", title: `正在${STEP_LABELS[release.step]}`, detail: "" };
    case "succeeded":
      return {
        tone: "ok",
        title: "发布成功",
        detail: `线上是提交 ${shortReleaseCommit(release.commit)}`,
      };
    case "failed":
      return { tone: "fail", title: FAILED_TITLES[failureKind(release)], detail: release.reason };
    case "interrupted":
      return { tone: "neutral", title: "发布被打断", detail: release.reason };
  }
}

/** 绑定行里「上一次发布的结果」那一句（短）；原因放在悬停里。 */
export function lastReleaseLabel(
  release: Pick<Release, "status" | "step" | "switchedBack">,
): string {
  switch (release.status) {
    case "running":
      return `在跑（${STEP_LABELS[release.step]}）`;
    case "succeeded":
      return "成功";
    case "failed":
      return `失败，${FAILED_LABELS[failureKind(release)]}`;
    case "interrupted":
      return "被打断";
  }
}
