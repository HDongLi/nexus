import { StatusBadge } from "@nexus/ui-kit";
import { stalkerNavBadgeOf } from "../../lib/stalker.ts";
import { useStalkerNavCounts } from "../../lib/use-stalker.ts";

/**
 * 侧栏「待我接球」导航项右侧计数徽标（2026-12-11 T-0122，设计 3B §5.1）。
 * 仅在 faceModeQuery 已解析且不为 "prod" 时发起 60 秒轮询；合计为 0 或拉取失败时不渲染。
 */
export function StalkerNavBadge() {
  const query = useStalkerNavCounts();
  const counts = query.data?.ok === true ? query.data.data.counts : null;
  if (counts === null) return null;
  const badge = stalkerNavBadgeOf(counts);
  if (badge === null) return null;
  return (
    <span className="ml-auto" title={badge.title} aria-label={badge.title}>
      <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
    </span>
  );
}
