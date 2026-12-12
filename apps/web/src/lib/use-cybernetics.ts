import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import type { PatchCyberneticsRuleBody } from "./cybernetics-guardrail.ts";
import {
  CYBERNETICS_POLL_MS,
  type BridgeGatewayNodeSnapshot,
  type CreateRouteProposalInput,
  type CyberneticsApproval,
  type CyberneticsEvaluation,
  type CyberneticsEvaluationVerdict,
  type CyberneticsRule,
  type CyberneticsRuleVersion,
} from "./cybernetics.ts";
import { faceModeQuery } from "./face-mode.ts";
import type { Explanation } from "./failure.ts";
import { displayNameOf } from "./projects.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";
import { useEndpoint, useOutcome } from "./use-endpoint.ts";
import { explainWave3Failure, outcomeFailureOf } from "./wave3-failure.ts";

/**
 * 「控制芯核」侧栏待确认单徽标与系统管理员管理页数据钩子（2026-12-11 T-0122，设计 3B §5.1–§5.2）。
 * 侧栏徽标仅在 faceModeQuery 已落定、非 "prod" 且 isAdmin 为真时启用；管理页钩子仅在 AdminPage 内调用，非超管 0 请求。
 */

export const cyberneticsNavKey: readonly string[] = ["cybernetics", "nav-approvals"];

function useStickyValue<T>(outcome: Outcome<T> | undefined): T | undefined {
  const lastRef = useRef<T | undefined>(undefined);
  if (outcome?.ok === true) lastRef.current = outcome.data;
  return outcome?.ok === true ? outcome.data : lastRef.current;
}

export function useCyberneticsNavCounts() {
  const faceQuery = useQuery(faceModeQuery);
  const me = useCurrentUser();
  const enabled =
    faceQuery.data !== undefined && faceQuery.data !== "prod" && me.data?.isAdmin === true;

  return useOutcome(
    [...cyberneticsNavKey],
    () =>
      callApi(() =>
        api.GET("/api/v1/cybernetics/approvals", {
          params: { query: { status: "pending", limit: 1 } },
        }),
      ),
    CYBERNETICS_POLL_MS,
    enabled,
  );
}

export function useCyberneticsPage() {
  const queryClient = useQueryClient();
  const expire = useExpireSession();

  const [proposalOpen, setProposalOpen] = useState(false);
  const [verdictFilter, setVerdictFilter] = useState<"" | CyberneticsEvaluationVerdict>("");
  const [versionRuleId, setVersionRuleId] = useState<string | null>(null);

  const approvalsQuery = useEndpoint(
    ["cybernetics", "approvals"],
    () => api.GET("/api/v1/cybernetics/approvals", { params: { query: { limit: 50 } } }),
    CYBERNETICS_POLL_MS,
  );

  const nodesQuery = useEndpoint(["bridge", "ai-gateway-nodes"], () =>
    api.GET("/api/v1/bridge/ai-gateway-nodes"),
  );

  const rulesQuery = useEndpoint(["cybernetics", "rules"], () =>
    api.GET("/api/v1/cybernetics/rules"),
  );

  const projectsQuery = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));

  const evaluationsQuery = useEndpoint(
    ["cybernetics", "evaluations", verdictFilter],
    () =>
      api.GET("/api/v1/cybernetics/evaluations", {
        params: {
          query: verdictFilter === "" ? { limit: 50 } : { verdict: verdictFilter, limit: 50 },
        },
      }),
    CYBERNETICS_POLL_MS,
  );

  const versionsQuery = useEndpoint(
    ["cybernetics", "rule-versions", versionRuleId ?? ""],
    () =>
      api.GET("/api/v1/cybernetics/rules/{ruleId}/versions", {
        params: { path: { ruleId: versionRuleId ?? "" } },
      }),
    false,
    versionRuleId !== null,
  );

  // 主列表刷新时同步更新侧栏待确认单计数缓存。
  useEffect(() => {
    if (approvalsQuery.data?.ok !== true) return;
    const { approvals, pendingCount } = approvalsQuery.data.data;
    const pendingSlice = approvals.filter((a) => a.status === "pending").slice(0, 1);
    queryClient.setQueryData([...cyberneticsNavKey], {
      ok: true,
      data: { approvals: pendingSlice, pendingCount },
    });
  }, [approvalsQuery.data, queryClient]);

  const approvalsSticky = useStickyValue(approvalsQuery.data);
  const nodesSticky = useStickyValue(nodesQuery.data);
  const rulesSticky = useStickyValue(rulesQuery.data);
  const evaluationsSticky = useStickyValue(evaluationsQuery.data);

  const approvals: readonly CyberneticsApproval[] | undefined = approvalsSticky?.approvals;
  const pendingCount = approvalsSticky?.pendingCount ?? 0;
  const gatewayNodes: readonly BridgeGatewayNodeSnapshot[] = nodesSticky?.nodes ?? [];
  const rules: readonly CyberneticsRule[] | undefined = rulesSticky?.rules;
  const activeCooldownCount = rulesSticky?.activeCooldownCount ?? 0;
  const evaluations: readonly CyberneticsEvaluation[] | undefined = evaluationsSticky?.evaluations;
  const ruleVersions: readonly CyberneticsRuleVersion[] =
    versionsQuery.data?.ok === true ? versionsQuery.data.data.versions : [];
  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    if (projectsQuery.data?.ok === true) {
      for (const proj of projectsQuery.data.data.projects) map.set(proj.id, displayNameOf(proj));
    }
    return map;
  }, [projectsQuery.data]);

  const createProposal = useCallback(
    async (
      body: CreateRouteProposalInput,
    ): Promise<
      { ok: true; approval: CyberneticsApproval } | { ok: false; failure: Explanation }
    > => {
      const res = await callApi(() => api.POST("/api/v1/cybernetics/route-proposals", { body }));
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        return { ok: false, failure: explainWave3Failure(res.failure, res.details) };
      }
      void queryClient.invalidateQueries({ queryKey: ["cybernetics"] });
      void queryClient.invalidateQueries({ queryKey: ["literature"] });
      return { ok: true, approval: res.data.approval };
    },
    [expire, queryClient],
  );

  const decideApproval = useCallback(
    async (
      approvalId: string,
      decision: "approve" | "reject",
      note: string,
    ): Promise<
      { ok: true; approval: CyberneticsApproval } | { ok: false; failure: Explanation }
    > => {
      const trimmed = note.trim();
      const body = trimmed === "" ? {} : { note: trimmed };
      const res = await callApi(() =>
        decision === "approve"
          ? api.POST("/api/v1/cybernetics/approvals/{approvalId}/approve", {
              params: { path: { approvalId } },
              body,
            })
          : api.POST("/api/v1/cybernetics/approvals/{approvalId}/reject", {
              params: { path: { approvalId } },
              body,
            }),
      );
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        if (
          res.failure.status === 409 ||
          res.failure.status === 502 ||
          res.failure.status === 422
        ) {
          void queryClient.invalidateQueries({ queryKey: ["cybernetics", "approvals"] });
        }
        return { ok: false, failure: explainWave3Failure(res.failure, res.details) };
      }
      void queryClient.invalidateQueries({ queryKey: ["cybernetics"] });
      void queryClient.invalidateQueries({ queryKey: ["bridge", "ai-gateway-nodes"] });
      void queryClient.invalidateQueries({ queryKey: ["ai-gateway"] });
      void queryClient.invalidateQueries({ queryKey: ["literature"] });
      return { ok: true, approval: res.data.approval };
    },
    [expire, queryClient],
  );

  const patchRule = useCallback(
    async (
      ruleId: string,
      body: PatchCyberneticsRuleBody,
    ): Promise<{ ok: true; rule: CyberneticsRule } | { ok: false; failure: Explanation }> => {
      const res = await callApi(() =>
        api.PATCH("/api/v1/cybernetics/rules/{ruleId}", {
          params: { path: { ruleId } },
          body,
        }),
      );
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        return { ok: false, failure: explainWave3Failure(res.failure, res.details) };
      }
      void queryClient.invalidateQueries({ queryKey: ["cybernetics", "rules"] });
      void queryClient.invalidateQueries({ queryKey: ["cybernetics", "rule-versions", ruleId] });
      void queryClient.invalidateQueries({ queryKey: ["literature"] });
      return { ok: true, rule: res.data.rule };
    },
    [expire, queryClient],
  );

  const refreshAll = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: ["cybernetics"] });
    void queryClient.invalidateQueries({ queryKey: ["bridge", "ai-gateway-nodes"] });
  }, [queryClient]);

  return {
    proposalOpen,
    setProposalOpen,
    approvals,
    pendingCount,
    projectNames,
    approvalsPending: approvalsQuery.isPending && approvalsSticky === undefined,
    approvalsFailure: outcomeFailureOf(approvalsQuery.data),
    gatewayNodes,
    nodesPending: nodesQuery.isPending && nodesSticky === undefined,
    nodesFailure: outcomeFailureOf(nodesQuery.data),
    rules,
    activeCooldownCount,
    rulesPending: rulesQuery.isPending && rulesSticky === undefined,
    rulesFailure: outcomeFailureOf(rulesQuery.data),
    verdictFilter,
    setVerdictFilter,
    evaluations,
    evaluationsPending: evaluationsQuery.isPending && evaluationsSticky === undefined,
    evaluationsFailure: outcomeFailureOf(evaluationsQuery.data),
    versionRuleId,
    openRuleVersions: (ruleId: string) => setVersionRuleId(ruleId),
    closeRuleVersions: () => setVersionRuleId(null),
    ruleVersions,
    versionsPending: versionsQuery.isPending,
    versionsFailure: versionRuleId === null ? null : outcomeFailureOf(versionsQuery.data),
    createProposal,
    decideApproval,
    patchRule,
    refreshAll,
  };
}

export type CyberneticsPageModel = ReturnType<typeof useCyberneticsPage>;
