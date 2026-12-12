import { InlineCode, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { ShieldCheck } from "lucide-react";
import { extractApprovalMcpToolTarget } from "../../lib/cybernetics-guardrail.ts";
import {
  approvalStatusBadgeOf,
  extractApprovalRouteTarget,
  type CyberneticsApproval,
} from "../../lib/cybernetics.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { McpApprovalCard } from "./mcp-approval-card.tsx";
import { RouteApprovalCard } from "./route-approval-card.tsx";

export interface ApprovalsPanelProps {
  approvals: readonly CyberneticsApproval[] | undefined;
  projectNames?: ReadonlyMap<string, string> | undefined;
  pending: boolean;
  failure: Explanation | null;
  onDecide: (
    approvalId: string,
    decision: "approve" | "reject",
    note: string,
  ) => Promise<{ ok: true; approval: CyberneticsApproval } | { ok: false; failure: Explanation }>;
}

/**
 * 控制芯核第一区：高影响动作统一确认单闸门（AI 网关路由切换 + 高危关键写 MCP 工具调用放行）
 * （2026-12-11 T-0122，2026-12-12 T-0138 拆薄并接入 allow_critical_mcp_tool 确认单）。
 */
export function ApprovalsPanel({
  approvals,
  projectNames,
  pending,
  failure,
  onDecide,
}: ApprovalsPanelProps) {
  const active = approvals?.filter((a) => a.status === "pending" || a.status === "executing") ?? [];
  const decided =
    approvals?.filter((a) => a.status === "approved" || a.status === "rejected") ?? [];

  return (
    <Panel
      title="高影响动作待确认单（AI 网关路由 / 高危 MCP 工具）"
      icon={<ShieldCheck />}
      aria-label="高影响动作待确认单"
      actions={
        <StatusBadge tone={active.length > 0 ? "warn" : "neutral"}>
          待确认 {String(active.length)} 项
        </StatusBadge>
      }
    >
      <div className="space-y-4">
        {failure !== null ? (
          <Notice
            tone="error"
            title={`确认单拉取失败：${failure.title}`}
            requestId={failure.requestId}
          >
            {failure.detail}
          </Notice>
        ) : null}

        {pending && approvals === undefined ? (
          <p className="text-ink-2">正在检查待确认的高影响动作确认单……</p>
        ) : null}

        {approvals !== undefined && active.length === 0 ? (
          <p className="text-ink-2">
            当前没有待确认的 AI 网关路由切换或高危 MCP
            工具放行确认单。常规排障与非高危工具在控制芯核护栏内自动放行，无需人工前置审批。
          </p>
        ) : null}

        {active.length > 0 ? (
          <ul aria-label="待处理路由切换确认单" className="space-y-3">
            {active.map((approval) =>
              approval.actionKind === "allow_critical_mcp_tool" ? (
                <McpApprovalCard
                  key={approval.id}
                  approval={approval}
                  projectName={
                    approval.projectId !== null ? projectNames?.get(approval.projectId) : undefined
                  }
                  onDecide={onDecide}
                />
              ) : (
                <RouteApprovalCard key={approval.id} approval={approval} onDecide={onDecide} />
              ),
            )}
          </ul>
        ) : null}

        {decided.length > 0 ? (
          <details className="rounded-control border border-border bg-fill px-4 py-3">
            <summary className="cursor-pointer select-none font-medium text-foreground">
              近期已裁决确认单（{String(decided.length)}）
            </summary>
            <ul aria-label="已裁决路由切换确认单" className="mt-3 space-y-2">
              {decided.map((item) => {
                const badge = approvalStatusBadgeOf(item.status);
                const summaryCode =
                  item.actionKind === "allow_critical_mcp_tool"
                    ? (() => {
                        const mcp = extractApprovalMcpToolTarget(
                          item.payload,
                          item.targetNode,
                          item.capability,
                        );
                        return `MCP · ${mcp.toolName} · ${mcp.mutabilityLabel}`;
                      })()
                    : (() => {
                        const routeTarget = extractApprovalRouteTarget(item.payload);
                        return `${item.targetNode} · ${item.capability ?? "—"} → ${routeTarget.modelLabel}`;
                      })();
                return (
                  <li
                    key={item.id}
                    className="space-y-1 rounded-control border border-border bg-card p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                        <span className="break-words font-medium text-foreground">
                          {item.title}
                        </span>
                        <InlineCode className="text-caption">{summaryCode}</InlineCode>
                      </div>
                      <span className="font-mono text-caption text-ink-3">
                        {formatLocalTime(item.decidedAt ?? item.updatedAt)}
                      </span>
                    </div>
                    {item.decisionNote !== null && item.decisionNote !== "" ? (
                      <p className="break-words text-ink-2">裁决备注：{item.decisionNote}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </details>
        ) : null}
      </div>
    </Panel>
  );
}
