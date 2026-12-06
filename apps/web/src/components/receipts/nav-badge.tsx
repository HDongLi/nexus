import { StatusBadge } from "@nexus/ui-kit";
import { totalBadgeLabel } from "../../lib/receipt-inbox.ts";
import { useReceiptInbox } from "../../lib/use-receipt-inbox.ts";

/**
 * 侧栏「回执」项上的徽章（设计 13「回执收件箱」，规格 A-87、A-89，2026-12-06 T-0098）：
 * 两栏未读之和，没有未读不显示；首次拉取失败不画（不冒充零）。全应用一份轮询由它挂起。
 */
export function ReceiptNavBadge() {
  const { user, platform } = useReceiptInbox();
  const label = totalBadgeLabel(user, platform);
  if (label === null) return null;
  return (
    <span className="ml-auto" aria-label={`未读回执 ${label}`}>
      <StatusBadge tone="warn">{label}</StatusBadge>
    </span>
  );
}
