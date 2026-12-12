import { InlineCode, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { formatResponseSlaSeconds, type TopologyDispatchResult } from "../../lib/agent-topology.ts";
import { STALKER_STATE_LABELS, stalkerDirectionLabel } from "../../lib/stalker.ts";
import { formatLocalTime } from "../../lib/time.ts";

/**
 * 受控拓扑派单成功后的回执卡片与直达 `/stalker`、`/literature` 深链（2026-12-11 T-0130，设计 §3.2 & §5.3）。
 */
export function TopologyDispatchReceipt({
  receipt,
  onCloseDrawer,
}: {
  receipt: TopologyDispatchResult;
  onCloseDrawer: () => void;
}) {
  return (
    <section
      aria-label="受控派单回执"
      className="space-y-2.5 rounded-card border border-border bg-fill p-3.5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone="ok">
          {receipt.deduplicated ? "幂等命中在途任务" : "已投递队列并开卷"}
        </StatusBadge>
        <span className="text-caption text-ink-3">
          {STALKER_STATE_LABELS[receipt.speechAct]} · {stalkerDirectionLabel(receipt.direction)} ·
          hop={String(receipt.hop)}/3
        </span>
      </div>

      <div className="space-y-1 text-caption text-ink-2">
        <p className="break-all">
          队列任务：<InlineCode>{receipt.taskId}</InlineCode>
        </p>
        <p className="break-all">
          因果案卷：<InlineCode>{receipt.caseKey}</InlineCode>
        </p>
        <p className="font-mono text-ink-3">约定死线：{formatLocalTime(receipt.deadlineAt)}</p>
        {receipt.responseSlaSeconds !== null ? (
          <p className="text-ink-2">
            继承岗位接球 SLA：{formatResponseSlaSeconds(receipt.responseSlaSeconds)}
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Link
          to="/stalker"
          onClick={onCloseDrawer}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          前往待我接球核验
        </Link>
        <Link
          to="/literature"
          search={{ q: receipt.caseKey, tab: "why" }}
          onClick={onCloseDrawer}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          前往文献馆核验案卷
        </Link>
      </div>
    </section>
  );
}
