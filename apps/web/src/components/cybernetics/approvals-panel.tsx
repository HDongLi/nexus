import {
  ConfirmButton,
  InlineCode,
  Notice,
  Panel,
  StatusBadge,
  TextInput,
  buttonClass,
} from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, ShieldCheck } from "lucide-react";
import { useState } from "react";
import {
  approvalStatusBadgeOf,
  extractApprovalRouteTarget,
  type CyberneticsApproval,
} from "../../lib/cybernetics.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface ApprovalsPanelProps {
  approvals: readonly CyberneticsApproval[] | undefined;
  pending: boolean;
  failure: Explanation | null;
  onDecide: (
    approvalId: string,
    decision: "approve" | "reject",
    note: string,
  ) => Promise<{ ok: true; approval: CyberneticsApproval } | { ok: false; failure: Explanation }>;
}

const APPROVE_CONSEQUENCE =
  "确认后将原子锁定该确认单并向目标节点签名下发新的 AI 网关模型路由配置，生效后自动回写文献馆核销。";
const REJECT_CONSEQUENCE =
  "驳回后目标节点的现有模型路由保持不变，本张确认单将归档结案并释放该节点同能力的在途互斥锁。";

function ActiveApprovalCard({
  approval,
  onDecide,
}: {
  approval: CyberneticsApproval;
  onDecide: ApprovalsPanelProps["onDecide"];
}) {
  const [note, setNote] = useState("");
  const [busyDecision, setBusyDecision] = useState<"approve" | "reject" | null>(null);
  const [armedAction, setArmedAction] = useState<"approve" | "reject" | null>(null);
  const [actionFailure, setActionFailure] = useState<Explanation | null>(null);

  const badge = approvalStatusBadgeOf(approval.status);
  const target = extractApprovalRouteTarget(approval.payload);
  const locked = busyDecision !== null || approval.status === "executing";

  const runDecision = async (decision: "approve" | "reject"): Promise<void> => {
    if (locked) return;
    setArmedAction(null);
    setActionFailure(null);
    setBusyDecision(decision);
    const res = await onDecide(approval.id, decision, note);
    setBusyDecision(null);
    if (!res.ok) {
      setActionFailure(res.failure);
    }
  };

  return (
    <li
      aria-label={`路由切换确认单 ${approval.title}`}
      className="space-y-3 rounded-card border border-border bg-card p-4"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
            <InlineCode className="text-caption">节点 {approval.targetNode}</InlineCode>
            {approval.capability !== null ? (
              <InlineCode className="text-caption">能力 {approval.capability}</InlineCode>
            ) : null}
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

      <div className="grid grid-cols-1 gap-2 rounded-control border border-border bg-fill p-3 sm:grid-cols-3">
        <div className="min-w-0">
          <span className="block text-caption text-ink-3">拟切换供应商</span>
          <span className="block break-words font-mono text-foreground">
            {target.providerLabel}
          </span>
        </div>
        <div className="min-w-0">
          <span className="block text-caption text-ink-3">拟切换模型</span>
          <span className="block break-words font-mono font-medium text-foreground">
            {target.modelLabel}
          </span>
        </div>
        <div className="min-w-0">
          <span className="block text-caption text-ink-3">建单时间</span>
          <span className="block font-mono text-foreground">
            {formatLocalTime(approval.createdAt)}
          </span>
        </div>
      </div>

      {approval.lastError !== null ? (
        <Notice
          tone="error"
          title={`上次跨面下发未完成（累计失败 ${String(approval.failCount)} 次）`}
        >
          {approval.lastError}
        </Notice>
      ) : null}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <TextInput
            label="裁决备注"
            placeholder="可选填写批准或驳回理由…"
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
            confirmLabel="再点一次确认下发"
            confirmTitle={APPROVE_CONSEQUENCE}
            onArm={() => {
              setArmedAction("approve");
              setActionFailure(null);
            }}
            onReset={() => setArmedAction((cur) => (cur === "approve" ? null : cur))}
            onConfirm={() => void runDecision("approve")}
          >
            {busyDecision === "approve" ? "正在下发…" : "批准并跨面下发"}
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
        <Notice tone="info" title="批准跨面下发之前">
          {APPROVE_CONSEQUENCE}
        </Notice>
      ) : null}

      {armedAction === "reject" ? (
        <Notice tone="info" title="驳回确认单之前">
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

/**
 * 控制芯核第一区：`ai-gateway` 模型路由切换确认单闸门（2026-12-11 T-0122，设计 3B §4.3 & §5.2）。
 */
export function ApprovalsPanel({ approvals, pending, failure, onDecide }: ApprovalsPanelProps) {
  const active = approvals?.filter((a) => a.status === "pending" || a.status === "executing") ?? [];
  const decided =
    approvals?.filter((a) => a.status === "approved" || a.status === "rejected") ?? [];

  return (
    <Panel
      title="AI 网关模型路由切换确认单"
      icon={<ShieldCheck />}
      aria-label="AI 网关模型路由切换确认单"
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
          <p className="text-ink-2">正在检查待确认的路由切换确认单……</p>
        ) : null}

        {approvals !== undefined && active.length === 0 ? (
          <p className="text-ink-2">
            当前没有待确认的 AI
            网关路由切换确认单。常规服务排障在三道熔断护栏内自动执行，无需人工前置审批。
          </p>
        ) : null}

        {active.length > 0 ? (
          <ul aria-label="待处理路由切换确认单" className="space-y-3">
            {active.map((approval) => (
              <ActiveApprovalCard key={approval.id} approval={approval} onDecide={onDecide} />
            ))}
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
                const target = extractApprovalRouteTarget(item.payload);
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
                        <InlineCode className="text-caption">
                          {item.targetNode} · {item.capability ?? "—"} → {target.modelLabel}
                        </InlineCode>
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
