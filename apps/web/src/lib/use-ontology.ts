import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Outcome } from "./api.ts";
import {
  EMPTY_ONTOLOGY_FILTER,
  buildOntologyObjectsQuery,
  ontologyOutcomeFailureOf,
  parseOntologyUriClient,
  type OntologyFilter,
  type OntologyLifecycleState,
  type OntologyObject,
  type OntologyObjectDetail,
  type OntologyObjectRef,
  type OntologyObjectType,
  type OntologyRelation,
  type OntologySearch,
  type OntologySummary,
} from "./ontology.ts";
import { useEndpoint } from "./use-endpoint.ts";

/**
 * 企业纯粹客观语义本体（`/ontology`）查询与连续图谱漫游状态钩子（2026-12-12 T-0138，设计 §6.2）。
 * 仅在已通过 `prod` 拦截与两级管理员身份校验后挂载，普通用户零本体 API 请求。
 */

function useStickyValue<T>(outcome: Outcome<T> | undefined): T | undefined {
  const lastRef = useRef<T | undefined>(undefined);
  if (outcome?.ok === true) lastRef.current = outcome.data;
  return outcome?.ok === true ? outcome.data : lastRef.current;
}

function resolveInitialRef(search: OntologySearch): OntologyObjectRef | null {
  if (search.uri !== undefined) {
    const parsed = parseOntologyUriClient(search.uri);
    if (parsed !== null) return parsed;
  }
  if (search.objectType !== undefined && search.objectId !== undefined) {
    return { objectType: search.objectType, objectId: search.objectId };
  }
  return null;
}

export function useOntologyPage(initialSearch: OntologySearch) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<OntologyFilter>(() => ({
    ...EMPTY_ONTOLOGY_FILTER,
    ...(initialSearch.q === undefined ? {} : { q: initialSearch.q }),
  }));
  const [selectedRef, setSelectedRef] = useState<OntologyObjectRef | null>(() =>
    resolveInitialRef(initialSearch),
  );

  useEffect(() => {
    const nextRef = resolveInitialRef(initialSearch);
    if (nextRef !== null) setSelectedRef(nextRef);
    if (initialSearch.q !== undefined) {
      setFilter((prev) => ({ ...prev, q: initialSearch.q ?? "" }));
    }
  }, [initialSearch.uri, initialSearch.objectType, initialSearch.objectId, initialSearch.q]);

  const summaryQuery = useEndpoint(["ontology", "summary"], () =>
    api.GET("/api/v1/ontology/summary"),
  );

  const listQuery = useEndpoint(
    [
      "ontology",
      "objects",
      filter.q.trim(),
      filter.objectType,
      filter.lifecycleState,
      filter.relation,
    ],
    () =>
      api.GET("/api/v1/ontology/objects", {
        params: { query: buildOntologyObjectsQuery(filter) },
      }),
  );

  const summary: OntologySummary | undefined = useStickyValue(summaryQuery.data);
  const objectsSticky = useStickyValue(listQuery.data);
  const objects: readonly OntologyObject[] | undefined = objectsSticky?.items;

  const activeRef: OntologyObjectRef | null = useMemo(() => {
    if (selectedRef !== null) return selectedRef;
    const first = objects?.[0];
    if (first === undefined) return null;
    return { objectType: first.objectType, objectId: first.objectId };
  }, [objects, selectedRef]);

  const detailQuery = useEndpoint(
    ["ontology", "object", activeRef?.objectType ?? "", activeRef?.objectId ?? ""],
    () =>
      api.GET("/api/v1/ontology/objects/{objectType}/{objectId}", {
        params: {
          path: {
            objectType: activeRef?.objectType ?? "project",
            objectId: activeRef?.objectId ?? "",
          },
        },
      }),
    false,
    activeRef !== null,
  );

  const detail: OntologyObjectDetail | undefined =
    detailQuery.data?.ok === true ? detailQuery.data.data : undefined;

  const selectObject = useCallback((objectType: OntologyObjectType, objectId: string): void => {
    setSelectedRef({ objectType, objectId });
  }, []);

  const toggleObjectType = useCallback((objectType: OntologyObjectType): void => {
    setFilter((prev) => ({
      ...prev,
      objectType: prev.objectType === objectType ? "" : objectType,
    }));
  }, []);

  const toggleRelation = useCallback((relation: OntologyRelation): void => {
    setFilter((prev) => ({
      ...prev,
      relation: prev.relation === relation ? "" : relation,
    }));
  }, []);

  const setLifecycleState = useCallback((lifecycleState: "" | OntologyLifecycleState): void => {
    setFilter((prev) => ({ ...prev, lifecycleState }));
  }, []);

  const resetFilter = useCallback((): void => {
    setFilter(EMPTY_ONTOLOGY_FILTER);
  }, []);

  const refresh = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: ["ontology"] });
  }, [queryClient]);

  return {
    filter,
    setFilter,
    resetFilter,
    toggleObjectType,
    toggleRelation,
    setLifecycleState,
    summary,
    summaryPending: summaryQuery.isPending && summary === undefined,
    summaryFailure: ontologyOutcomeFailureOf(summaryQuery.data),
    objects,
    listPending: listQuery.isPending && objectsSticky === undefined,
    listFailure: ontologyOutcomeFailureOf(listQuery.data),
    activeRef,
    selectObject,
    detail,
    detailPending: detailQuery.isPending && activeRef !== null,
    detailFailure: activeRef === null ? null : ontologyOutcomeFailureOf(detailQuery.data),
    refresh,
  };
}

export type OntologyPageModel = ReturnType<typeof useOntologyPage>;
