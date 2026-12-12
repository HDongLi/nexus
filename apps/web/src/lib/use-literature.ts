import type { ApiFailure } from "@nexus/api-client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import type { Explanation, FailureDetails } from "./failure.ts";
import {
  EMPTY_LITERATURE_FILTER,
  buildLiteratureCasesQuery,
  extractCaseSpeechActTrace,
  literatureCasesKey,
  mergeLiteratureSearchIntoFilter,
  type FeedbackVerdict,
  type LiteratureCase,
  type LiteratureCaseFeedback,
  type LiteratureCaseObject,
  type LiteratureCaseWhy,
  type LiteratureDetailTab,
  type LiteratureEntry,
  type LiteratureFacets,
  type LiteratureFilter,
  type LiteratureIntentGenre,
  type LiteratureSearch,
} from "./literature.ts";
import { displayNameOf, type Project } from "./projects.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";
import { useAdministeredProjects } from "./use-administered-projects.ts";
import { useEndpoint } from "./use-endpoint.ts";
import { explainWave3Failure, outcomeFailureOf } from "./wave3-failure.ts";

/**
 * 「文献馆」页面数据检索、三层分面计数、8×8 言行步马尔可夫联动、分类校准与现实反馈打标钩子
 * （2026-12-11 T-0122，2026-12-12 T-0126 扩展 Wave 5A 三层分面档案柜）。
 */

function useStickyValue<T>(outcome: Outcome<T> | undefined): T | undefined {
  const lastRef = useRef<T | undefined>(undefined);
  if (outcome?.ok === true) lastRef.current = outcome.data;
  return outcome?.ok === true ? outcome.data : lastRef.current;
}

function explainActionFailure(failure: ApiFailure, details: FailureDetails): Explanation {
  const explained = explainWave3Failure(failure, details);
  return explained.requestId === undefined && failure.requestId !== "unknown"
    ? { ...explained, requestId: failure.requestId }
    : explained;
}

export function useLiteraturePage(initialSearch: LiteratureSearch) {
  const queryClient = useQueryClient();
  const me = useCurrentUser();
  const expire = useExpireSession();
  const administered = useAdministeredProjects();
  const isSystemAdmin = me.data?.isAdmin === true;

  const [filter, setFilter] = useState<LiteratureFilter>(() =>
    mergeLiteratureSearchIntoFilter(EMPTY_LITERATURE_FILTER, initialSearch),
  );
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<LiteratureDetailTab>(initialSearch.tab ?? "timeline");
  const [tokensOpen, setTokensOpen] = useState(false);

  const [taggingVerdict, setTaggingVerdict] = useState<FeedbackVerdict | null>(null);
  const [tagFailure, setTagFailure] = useState<Explanation | null>(null);
  const [tagSavedVerdict, setTagSavedVerdict] = useState<FeedbackVerdict | null>(null);

  const [calibrating, setCalibrating] = useState(false);
  const [calibrateFailure, setCalibrateFailure] = useState<Explanation | null>(null);
  const [calibrateSaved, setCalibrateSaved] = useState(false);

  useEffect(() => {
    setFilter((prev) => mergeLiteratureSearchIntoFilter(prev, initialSearch));
    if (initialSearch.tab !== undefined) setDetailTab(initialSearch.tab);
  }, [
    initialSearch.q,
    initialSearch.tab,
    initialSearch.businessDomain,
    initialSearch.intentGenre,
    initialSearch.objectType,
    initialSearch.objectId,
    initialSearch.objectUri,
  ]);

  const casesQuery = useEndpoint(literatureCasesKey(filter), () =>
    api.GET("/api/v1/literature/cases", { params: { query: buildLiteratureCasesQuery(filter) } }),
  );
  const facetsQuery = useEndpoint(["literature", "facets", filter.projectId], () =>
    filter.projectId === ""
      ? api.GET("/api/v1/literature/facets")
      : api.GET("/api/v1/literature/facets", {
          params: { query: { projectId: filter.projectId } },
        }),
  );
  const projectsQuery = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));

  const casesSticky = useStickyValue(casesQuery.data);
  const cases: readonly LiteratureCase[] | undefined = casesSticky?.cases;
  const facets: LiteratureFacets | undefined = useStickyValue(facetsQuery.data);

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
    setCalibrateFailure(null);
    setCalibrateSaved(false);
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

  const activeSummary = cases?.find((c) => c.id === activeCaseId);
  const detailCase: LiteratureCase | undefined =
    detailQuery.data?.ok === true ? detailQuery.data.data.case : activeSummary;
  const entries: readonly LiteratureEntry[] =
    detailQuery.data?.ok === true ? detailQuery.data.data.entries : [];
  const feedbacks: readonly LiteratureCaseFeedback[] =
    detailQuery.data?.ok === true ? detailQuery.data.data.feedbacks : [];
  const whyData: LiteratureCaseWhy | undefined =
    whyQuery.data?.ok === true ? whyQuery.data.data : undefined;

  const markovProjectId =
    detailCase?.projectId ?? (filter.projectId !== "" ? filter.projectId : null);
  const markovQuery = useEndpoint(["stalker", "metrics", markovProjectId ?? "all"], () =>
    markovProjectId === null
      ? api.GET("/api/v1/stalker/metrics")
      : api.GET("/api/v1/stalker/metrics", { params: { query: { projectId: markovProjectId } } }),
  );
  const markovMetrics = useStickyValue(markovQuery.data)?.metrics;
  const speechActTrace = useMemo(
    () => extractCaseSpeechActTrace(entries, markovMetrics),
    [entries, markovMetrics],
  );

  const projects: readonly Project[] =
    projectsQuery.data?.ok === true ? projectsQuery.data.data.projects : [];
  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, displayNameOf(p));
    return map;
  }, [projects]);

  const canManageActiveCase =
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
        setTagFailure(explainActionFailure(res.failure, res.details));
        return false;
      }
      setTagSavedVerdict(verdict);
      void queryClient.invalidateQueries({ queryKey: ["literature"] });
      return true;
    },
    [activeCaseId, expire, queryClient, taggingVerdict],
  );

  const calibrateCaseTaxonomy = useCallback(
    async (input: {
      businessDomain: string;
      intentGenre: LiteratureIntentGenre;
    }): Promise<boolean> => {
      if (activeCaseId === null || calibrating) return false;
      setCalibrating(true);
      setCalibrateFailure(null);
      setCalibrateSaved(false);
      const res = await callApi(() =>
        api.PATCH("/api/v1/literature/cases/{caseId}/taxonomy", {
          params: { path: { caseId: activeCaseId } },
          body: { businessDomain: input.businessDomain, intentGenre: input.intentGenre },
        }),
      );
      setCalibrating(false);
      if (!res.ok) {
        if (res.failure.code === "auth_required") {
          expire();
          return false;
        }
        setCalibrateFailure(explainActionFailure(res.failure, res.details));
        return false;
      }
      setCalibrateSaved(true);
      void queryClient.invalidateQueries({ queryKey: ["literature"] });
      return true;
    },
    [activeCaseId, calibrating, expire, queryClient],
  );

  const refresh = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: ["literature"] });
    void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
    void queryClient.invalidateQueries({ queryKey: ["stalker", "metrics"] });
  }, [queryClient]);

  return {
    isSystemAdmin,
    filter,
    setFilter,
    setBusinessDomain: (businessDomain: string) =>
      setFilter((prev) => ({ ...prev, businessDomain })),
    setIntentGenre: (intentGenre: "" | LiteratureIntentGenre) =>
      setFilter((prev) => ({ ...prev, intentGenre })),
    filterByCaseObject: (obj: Pick<LiteratureCaseObject, "objectType" | "objectId" | "label">) =>
      setFilter((prev) => ({
        ...prev,
        objectType: obj.objectType,
        objectId: obj.objectId,
        objectLabel: obj.label,
        objectUri: "",
      })),
    clearObjectAnchor: () =>
      setFilter((p) => ({ ...p, objectType: "", objectId: "", objectLabel: "", objectUri: "" })),
    resetFilter: () => setFilter(EMPTY_LITERATURE_FILTER),
    facets,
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
    speechActTrace,
    detailPending: detailQuery.isPending,
    detailFailure: activeCaseId === null ? null : outcomeFailureOf(detailQuery.data),
    whyData,
    whyPending: whyQuery.isPending,
    whyFailure:
      activeCaseId === null || detailTab !== "why" ? null : outcomeFailureOf(whyQuery.data),
    canTagActiveCase: canManageActiveCase,
    taggingVerdict,
    tagFailure,
    tagSavedVerdict,
    tagCaseFeedback,
    canCalibrateActiveCase: canManageActiveCase,
    calibrating,
    calibrateFailure,
    calibrateSaved,
    calibrateCaseTaxonomy,
    tokensOpen,
    openTokens: () => setTokensOpen(true),
    closeTokens: () => setTokensOpen(false),
    onSessionExpired: () => expire(),
    refresh,
  };
}

export type LiteraturePageModel = ReturnType<typeof useLiteraturePage>;
