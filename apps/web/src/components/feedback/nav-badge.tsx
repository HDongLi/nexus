import { StatusBadge } from "@nexus/ui-kit";
import { badgeInfo } from "../../lib/feedback.ts";
import { useFeedbackCounts } from "../../lib/use-feedback.ts";

/**
 * 侧栏「意见」项上的徽章（设计 11 裁决 1，2026-12-03 T-0094）：旧的顶栏在新壳里没有对应物，徽章跟着导航项走，
 * 管理员在每一页都看得到。只显示要紧的那一个数（待分拣优先），悬停的说明里给全；两个数都是零就不画。
 * 取失败也不画——不冒充零，下次轮询再试。只有管理员有这一项，所以这个组件只挂在管理员的侧栏里：
 * 计数接口是管理员的，非管理员一条管理请求都不发（规格 FB-40）。
 */
export function FeedbackNavBadge() {
  const counts = useFeedbackCounts();
  const info = counts.data?.ok === true ? badgeInfo(counts.data.data) : null;
  if (info === null) return null;
  return (
    <span className="ml-auto" title={info.title}>
      <StatusBadge tone={info.tone}>{info.label}</StatusBadge>
    </span>
  );
}
