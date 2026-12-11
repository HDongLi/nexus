import { StatusBadge } from "@nexus/ui-kit";
import { useCyberneticsNavCounts } from "../../lib/use-cybernetics.ts";

/**
 * 侧栏「控制芯核」导航项右侧待确认单计数徽标（2026-12-11 T-0122，设计 3B §5.1）。
 * 仅在 faceModeQuery 已落定、不为 "prod" 且当前用户为系统管理员时轮询；待确认单为 0 时隐藏。
 */
export function CyberneticsNavBadge() {
  const query = useCyberneticsNavCounts();
  const pendingCount = query.data?.ok === true ? query.data.data.pendingCount : 0;
  if (pendingCount <= 0) return null;
  const title = `待确认路由切换单 ${String(pendingCount)} 项`;
  return (
    <span className="ml-auto" title={title} aria-label={title}>
      <StatusBadge tone="warn">{String(pendingCount)}</StatusBadge>
    </span>
  );
}
