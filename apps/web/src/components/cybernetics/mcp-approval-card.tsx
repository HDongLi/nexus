import {
  ConfirmButton,
  InlineCode,
  Notice,
  StatusBadge,
  TextInput,
  buttonClass,
} from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";
import { useState } from "react";
import { extractApprovalMcpToolTarget } from "../../lib/cybernetics-guardrail.ts";
import { approvalStatusBadgeOf, type CyberneticsApproval } from "../../lib/cybernetics.ts";
import type { Explanation } from "../../lib/failure.ts";
import { mutabilityBadgeOf } from "../../lib/ontology.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface McpApprovalCardProps {
  approval: CyberneticsApproval;
  projectName?: string | undefined;
  onDecide: (
    approvalId: string,
    decision: "approve" | "reject",
    note: string,
  ) => Promise<{ ok: true; approval: CyberneticsApproval } | { ok: false; failure: Explanation }>;
}

const APPROVE_CONSEQUENCE =
  "确认后将批准该高危 MCP 工具在当前工程与工具作用域内的临时放行授权；调用方在有效期内重试 tools/call 将直接放行并写入护栏审计流。";
const REJECT_CONSEQUENCE =
  "驳回后本次高危 MCP 工具放行请求将归档结案；后续同工具调用仍会被控制芯核护栏阻断。";

/**
 * 控制芯核「高危关键写 MCP 工具调用放行确认单（allow_critical_mcp_tool）」交互卡片
 * （2026-12-12 T-0138，设计 §5.3 & §6.2；8 秒两步确认防误点）。
 */
export function McpApprovalCard({ approval, projectName, onDecide }: McpApprovalCardProps) {
  const [note, setNote] = useState("");
  const [busyDecision, setBusyDecision] = useState<"approve" | "reject" | null>(null);
  const [armedAction, setArmedAction] = useState<"approve" | "reject" | null>(null);
  const [actionFailure, setActionFailure] = useState<Explanation | null>(null);

  const badge = approvalStatusBadgeOf(approval.status);
  const target = extractApprovalMcpToolTarget(
    approval.payload,
    approval.targetNode,
    approval.capability,
  );
  const mutBadge = mutabilityBadgeOf(target.mutability);
  const locked = busyDecision !== null || approval.status === "executing";
  const projectLabel =
    projectName ?? (target.projectId !== "" ? target.projectId.slice(0, 8) : "未知工程");

  const runDecision = async (decision: "approve" | "reject"): Promise<void> => {
    if (locked) return;
    setArmedAction(null);
    setActionFailure(null);
    setBusyDecision(decision);
    const res = await onDecide(approval.id, decision, note);
    setBusyDecision(null);
    if (!res.ok) setActionFailure(res.failure);
  };

  return (
    <li
      aria-label={`高危 MCP 工具确认单 ${approval.title}`}
      className="space-y-3 rounded-card border border-border bg-card p-4"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
            <StatusBadge tone={mutBadge.tone}>{mutBadge.label}</StatusBadge>
            <InlineCode className="text-caption">服务 {target.serverSlug}</InlineCode>
            <InlineCode className="max-w-full whitespace-normal break-all text-caption">
              工具 {target.toolName}
            </InlineCode>
            <span className="font-mono text-caption text-ink-3">
              {approval.ruleId} v{String(approval.ruleVersion)}
            </span>
          </div>
          <h3 className="break-words font-medium text-foreground">{approval.title}</h3>
          <p className="break-words text-ink-2">{approval.summary}</p>
        </div>

        <Link
          to="/literature"
          search={{ q: approval.caseKey, tab: "why" }}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          <ArrowUpRight />
          查看案卷 /why
        </Link>
      </div>

      <div className="grid grid-cols-1 gap-2 rounded-control border border-border bg-fill p-3 sm:grid-cols-4">
        <div className="min-w-0">
          <span className="block text-caption text-ink-3">工程作用域</span>
          <span className="block break-words font-medium text-foreground">{projectLabel}</span>
        </div>
        <div className="min-w-0">
          <span className="block text-caption text-ink-3">调用令牌前缀</span>
          <span className="block break-all font-mono text-foreground">{target.tokenPrefix}</span>
        </div>
        <div className="min-w-0">
          <span className="block text-caption text-ink-3">授权有效期</span>
          <span className="block font-mono text-foreground">{target.grantTtlLabel}</span>
        </div>
        <div className="min-w-0">
          <span className="block text-caption text-ink-3">建单时间</span>
          <span className="block font-mono text-foreground">
            {formatLocalTime(approval.createdAt)}
          </span>
        </div>
      </div>

      {target.targetObjectLabels.length > 0 ? (
        <p className="text-caption text-ink-2">
          声明作用实体：{target.targetObjectLabels.join("、")}
        </p>
      ) : null}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <TextInput
            label="裁决备注"
            placeholder="可选填写批准放行或驳回理由…"
            autoComplete="off"
            disabled={locked}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <ConfirmButton
            variant="default"
            size="sm"
            disabled={locked}
            aria-busy={busyDecision === "approve"}
            confirmLabel="再点一次确认放行"
            confirmTitle={APPROVE_CONSEQUENCE}
            onArm={() => {
              setArmedAction("approve");
              setActionFailure(null);
            }}
            onReset={() => setArmedAction((cur) => (cur === "approve" ? null : cur))}
            onConfirm={() => void runDecision("approve")}
          >
            {busyDecision === "approve" ? "正在批准…" : "批准放行"}
          </ConfirmButton>

          <ConfirmButton
            variant="secondary"
            size="sm"
            disabled={locked}
            aria-busy={busyDecision === "reject"}
            confirmLabel="再点一次确认驳回"
            confirmTitle={REJECT_CONSEQUENCE}
            onArm={() => {
              setArmedAction("reject");
              setActionFailure(null);
            }}
            onReset={() => setArmedAction((cur) => (cur === "reject" ? null : cur))}
            onConfirm={() => void runDecision("reject")}
          >
            {busyDecision === "reject" ? "正在驳回…" : "驳回"}
          </ConfirmButton>
        </div>
      </div>

      {armedAction === "approve" ? (
        <Notice tone="info" title="批准高危 MCP 工具放行之前">
          {APPROVE_CONSEQUENCE}
        </Notice>
      ) : null}

      {armedAction === "reject" ? (
        <Notice tone="info" title="驳回高危 MCP 工具确认单之前">
          {REJECT_CONSEQUENCE}
        </Notice>
      ) : null}

      {actionFailure !== null ? (
        <Notice tone="error" title={actionFailure.title} requestId={actionFailure.requestId}>
          {actionFailure.detail}
        </Notice>
      ) : null}
    </li>
  );
}
