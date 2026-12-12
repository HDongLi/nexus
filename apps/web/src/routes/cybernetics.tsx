import { Button, PageBody, PageHeader } from "@nexus/ui-kit";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { Plus, RefreshCw } from "lucide-react";
import { AdminRequired } from "../components/admin-required.tsx";
import { ApprovalsPanel } from "../components/cybernetics/approvals-panel.tsx";
import { EvaluationsPanel } from "../components/cybernetics/evaluations-panel.tsx";
import { RouteProposalForm } from "../components/cybernetics/route-proposal-form.tsx";
import { RulesPanel } from "../components/cybernetics/rules-panel.tsx";
import { faceModeQuery, useFaceMode } from "../lib/face-mode.ts";
import { useCurrentUser } from "../lib/session.ts";
import { useCyberneticsPage } from "../lib/use-cybernetics.ts";

/**
 * 控制芯核路由 `/cybernetics`（2026-12-11 T-0122，设计 3B §5.1–§5.2）：
 * - `faceMode === "prod"` 时于 `beforeLoad` 立即重定向至 `/apps` 且首行 `return null`，0 条研发治理请求；
 * - 非系统管理员展示 `<AdminRequired>` 挡板卡，数据钩子仅在 `<CyberneticsAdminPage>` 内挂载，0 条越权请求。
 */
export const Route = createFileRoute("/cybernetics")({
  beforeLoad: async ({ context }) => {
    const mode = await context.queryClient.ensureQueryData(faceModeQuery);
    if (mode === "prod") throw redirect({ to: "/apps", replace: true });
  },
  head: () => ({ meta: [{ title: "控制芯核 · nexus" }] }),
  component: CyberneticsRoute,
});

function CyberneticsRoute() {
  const faceMode = useFaceMode();
  const me = useCurrentUser();

  if (faceMode === "prod") return null;

  if (me.data === undefined) {
    return (
      <>
        <PageHeader title="控制芯核" />
        <PageBody>
          <p className="text-ink-2">正在确认身份……</p>
        </PageBody>
      </>
    );
  }

  if (!me.data.isAdmin) {
    return <AdminRequired title="控制芯核" />;
  }

  return <CyberneticsAdminPage />;
}

function CyberneticsAdminPage() {
  const model = useCyberneticsPage();

  return (
    <>
      <PageHeader
        title="控制芯核"
        description="去官僚化版本化规则、三道防循环硬熔断审计流与跨面 AI 网关模型路由切换确认闸门"
        actions={
          <>
            <Button
              variant={model.proposalOpen ? "secondary" : "default"}
              size="sm"
              onClick={() => model.setProposalOpen((open) => !open)}
            >
              <Plus />
              拟定路由切换单
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refreshAll}>
              <RefreshCw />
            </Button>
          </>
        }
      />

      <PageBody wide>
        {model.proposalOpen ? (
          <RouteProposalForm
            nodes={model.gatewayNodes}
            nodesPending={model.nodesPending}
            nodesFailure={model.nodesFailure}
            onSubmit={model.createProposal}
            onClose={() => model.setProposalOpen(false)}
          />
        ) : null}

        <ApprovalsPanel
          approvals={model.approvals}
          projectNames={model.projectNames}
          pending={model.approvalsPending}
          failure={model.approvalsFailure}
          onDecide={model.decideApproval}
        />

        <RulesPanel
          rules={model.rules}
          activeCooldownCount={model.activeCooldownCount}
          pending={model.rulesPending}
          failure={model.rulesFailure}
          onPatchRule={model.patchRule}
          versionRuleId={model.versionRuleId}
          onOpenVersions={model.openRuleVersions}
          onCloseVersions={model.closeRuleVersions}
          ruleVersions={model.ruleVersions}
          versionsPending={model.versionsPending}
          versionsFailure={model.versionsFailure}
        />

        <EvaluationsPanel
          evaluations={model.evaluations}
          verdictFilter={model.verdictFilter}
          onVerdictFilterChange={model.setVerdictFilter}
          pending={model.evaluationsPending}
          failure={model.evaluationsFailure}
        />
      </PageBody>
    </>
  );
}
