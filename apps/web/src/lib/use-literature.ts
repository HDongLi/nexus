import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import type { Explanation } from "./failure.ts";
import {
  EMPTY_LITERATURE_FILTER,
  buildLiteratureCasesQuery,
  literatureCasesKey,
  type FeedbackVerdict,
  type LiteratureCase,
  type LiteratureCaseFeedback,
  type LiteratureCaseWhy,
  type LiteratureDetailTab,
  type LiteratureEntry,
  type LiteratureFilter,
  type LiteratureSearch,
} from "./literature.ts";
import { displayNameOf, type Project } from "./projects.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";
import { useAdministeredProjects } from "./use-administered-projects.ts";
import { useEndpoint } from "./use-endpoint.ts";
import { explainWave3Failure, outcomeFailureOf } from "./wave3-failure.ts";

/**
 * 「文献馆」页面数据检索、时间线、/why 四层因果溯源与现实反馈打标钩子（2026-12-11 T-0122，设计 3B §5.2）。
 */

function useStickyValue<T>(outcome: Outcome<T> | undefined): T | undefined {
  const lastRef = useRef<T | undefined>(undefined);
  if (outcome?.ok === true) lastRef.current = outcome.data;
  return outcome?.ok === true ? outcome.data : lastRef.current;
}

export function useLiteraturePage(initialSearch: LiteratureSearch) {
  const queryClient = useQueryClient();
  const me = useCurrentUser();
  const expire = useExpireSession();
  const administered = useAdministeredProjects();
  const isSystemAdmin = me.data?.isAdmin === true;

  const [filter, setFilter] = useState<LiteratureFilter>(() => ({
    ...EMPTY_LITERATURE_FILTER,
    ...(initialSearch.q === undefined ? {} : { q: initialSearch.q }),
  }));
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<LiteratureDetailTab>(initialSearch.tab ?? "timeline");
  const [tokensOpen, setTokensOpen] = useState(false);

  const [taggingVerdict, setTaggingVerdict] = useState<FeedbackVerdict | null>(null);
  const [tagFailure, setTagFailure] = useState<Explanation | null>(null);
  const [tagSavedVerdict, setTagSavedVerdict] = useState<FeedbackVerdict | null>(null);

  // 当从控制芯核确认单点击「查看案卷 /why」深链跳入时，自动同步检索词与视图标签页。
  useEffect(() => {
    if (initialSearch.q !== undefined) {
      setFilter((prev) => (prev.q === initialSearch.q ? prev : { ...prev, q: initialSearch.q! }));
    }
    if (initialSearch.tab !== undefined) {
      setDetailTab(initialSearch.tab);
    }
  }, [initialSearch.q, initialSearch.tab]);

  const casesQuery = useEndpoint(literatureCasesKey(filter), () =>
    api.GET("/api/v1/literature/cases", { params: { query: buildLiteratureCasesQuery(filter) } }),
  );
  const projectsQuery = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));

  const casesSticky = useStickyValue(casesQuery.data);
  const cases: readonly LiteratureCase[] | undefined = casesSticky?.cases;

  const activeCaseId = useMemo(() => {
    if (cases === undefined || cases.length === 0) return null;
    if (selectedCaseId !== null && cases.some((c) => c.id === selectedCaseId)) {
      return selectedCaseId;
    }
    return cases[0]?.id ?? null;
  }, [cases, selectedCaseId]);

  useEffect(() => {
    setTagFailure(null);
    setTagSavedVerdict(null);
  }, [activeCaseId]);

  const detailQuery = useEndpoint(
    ["literature", "case", activeCaseId ?? ""],
    () =>
      api.GET("/api/v1/literature/cases/{caseId}", {
        params: { path: { caseId: activeCaseId ?? "" } },
      }),
    false,
    activeCaseId !== null,
  );

  const whyQuery = useEndpoint(
    ["literature", "case-why", activeCaseId ?? ""],
    () =>
      api.GET("/api/v1/literature/cases/{caseId}/why", {
        params: { path: { caseId: activeCaseId ?? "" } },
      }),
    false,
    activeCaseId !== null && detailTab === "why",
  );

  const projects: readonly Project[] =
    projectsQuery.data?.ok === true ? projectsQuery.data.data.projects : [];
  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, displayNameOf(p));
    return map;
  }, [projects]);

  const activeSummary = cases?.find((c) => c.id === activeCaseId);
  const detailCase: LiteratureCase | undefined =
    detailQuery.data?.ok === true ? detailQuery.data.data.case : activeSummary;
  const entries: readonly LiteratureEntry[] =
    detailQuery.data?.ok === true ? detailQuery.data.data.entries : [];
  const feedbacks: readonly LiteratureCaseFeedback[] =
    detailQuery.data?.ok === true ? detailQuery.data.data.feedbacks : [];
  const whyData: LiteratureCaseWhy | undefined =
    whyQuery.data?.ok === true ? whyQuery.data.data : undefined;

  const canTagActiveCase =
    detailCase !== undefined &&
    (isSystemAdmin ||
      (detailCase.projectId !== null && administered.isProjectAdminOf(detailCase.projectId)));

  const tagCaseFeedback = useCallback(
    async (verdict: FeedbackVerdict, note: string): Promise<boolean> => {
      if (activeCaseId === null || taggingVerdict !== null) return false;
      setTaggingVerdict(verdict);
      setTagFailure(null);
      setTagSavedVerdict(null);

      const trimmed = note.trim();
      const res = await callApi(() =>
        api.PUT("/api/v1/literature/cases/{caseId}/feedback", {
          params: { path: { caseId: activeCaseId } },
          body: trimmed === "" ? { verdict } : { verdict, note: trimmed },
        }),
      );
      setTaggingVerdict(null);

      if (!res.ok) {
        if (res.failure.code === "auth_required") {
          expire();
          return false;
        }
        setTagFailure(explainWave3Failure(res.failure, res.details));
        return false;
      }

      setTagSavedVerdict(verdict);
      void queryClient.invalidateQueries({ queryKey: ["literature"] });
      return true;
    },
    [activeCaseId, expire, queryClient, taggingVerdict],
  );

  const refresh = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: ["literature"] });
    void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
  }, [queryClient]);

  return {
    isSystemAdmin,
    filter,
    setFilter,
    resetFilter: () => setFilter(EMPTY_LITERATURE_FILTER),
    projects,
    projectNames,
    cases,
    casesPending: casesQuery.isPending && casesSticky === undefined,
    casesFailure: outcomeFailureOf(casesQuery.data),
    activeCaseId,
    selectCase: (id: string) => setSelectedCaseId(id),
    detailTab,
    setDetailTab,
    detailCase,
    entries,
    feedbacks,
    detailPending: detailQuery.isPending,
    detailFailure: activeCaseId === null ? null : outcomeFailureOf(detailQuery.data),
    whyData,
    whyPending: whyQuery.isPending,
    whyFailure:
      activeCaseId === null || detailTab !== "why" ? null : outcomeFailureOf(whyQuery.data),
    canTagActiveCase,
    taggingVerdict,
    tagFailure,
    tagSavedVerdict,
    tagCaseFeedback,
    tokensOpen,
    openTokens: () => setTokensOpen(true),
    closeTokens: () => setTokensOpen(false),
    onSessionExpired: () => expire(),
    refresh,
  };
}

export type LiteraturePageModel = ReturnType<typeof useLiteraturePage>;
