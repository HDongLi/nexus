import {
  Button,
  InlineCode,
  Notice,
  PageBody,
  PageHeader,
  Panel,
  StatusBadge,
} from "@nexus/ui-kit";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { KeyRound, RefreshCw } from "lucide-react";
import { CaseDetailPanel } from "../components/literature/case-detail-panel.tsx";
import { CaseFilterBar } from "../components/literature/case-filter-bar.tsx";
import { CaseObjectChips } from "../components/literature/case-object-chips.tsx";
import { PhaseMatrixPanel } from "../components/literature/phase-matrix-panel.tsx";
import { TaxonomyFacetsBar } from "../components/literature/taxonomy-facets-bar.tsx";
import { LiteratureTokensDrawer } from "../components/literature/tokens-drawer.tsx";
import { faceModeQuery, useFaceMode } from "../lib/face-mode.ts";
import {
  feedbackVerdictBadgeOf,
  formatBusinessDomainLabel,
  formatIntentPhaseTransition,
  intentGenreBadgeOf,
  parseLiteratureSearch,
  resolveCaseBusinessDomains,
  severityBadgeOf,
  type LiteratureSearch,
} from "../lib/literature.ts";
import { formatLocalTime } from "../lib/time.ts";
import { useLiteraturePage } from "../lib/use-literature.ts";

/**
 * 文献馆路由 `/literature`（2026-12-11 T-0122，2026-12-12 T-0126 升级三层同心圆分面档案柜）：
 * `beforeLoad` + 首行 `return null` 双重守卫确保 `prod` 面零研发治理请求。
 */
export const Route = createFileRoute("/literature")({
  beforeLoad: async ({ context }) => {
    const mode = await context.queryClient.ensureQueryData(faceModeQuery);
    if (mode === "prod") throw redirect({ to: "/apps", replace: true });
  },
  validateSearch: (search: Record<string, unknown>): LiteratureSearch =>
    parseLiteratureSearch(search),
  head: () => ({ meta: [{ title: "文献馆 · nexus" }] }),
  component: LiteratureRoute,
});

function LiteratureRoute() {
  const faceMode = useFaceMode();
  if (faceMode === "prod") return null;
  return <LiteraturePage />;
}

function LiteraturePage() {
  const search = Route.useSearch();
  const model = useLiteraturePage(search);

  return (
    <>
      <PageHeader
        title="文献馆"
        description="三层同心圆事项分类档案柜：企业业务职能域、变更意图题材、OCEL 多锚点对象与 /why 四层因果溯源"
        actions={
          <>
            {model.isSystemAdmin ? (
              <Button variant="secondary" size="sm" onClick={model.openTokens}>
                <KeyRound />
                外部信号源令牌
              </Button>
            ) : null}
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refresh}>
              <RefreshCw />
            </Button>
          </>
        }
      />

      <PageBody wide>
        <PhaseMatrixPanel
          phaseMatrix={model.facets?.phaseMatrix}
          totalCases={model.facets?.totalCases ?? 0}
        />

        <TaxonomyFacetsBar
          facets={model.facets}
          filter={model.filter}
          onSelectBusinessDomain={model.setBusinessDomain}
          onSelectIntentGenre={model.setIntentGenre}
          onClearObjectAnchor={model.clearObjectAnchor}
        />

        <CaseFilterBar
          filter={model.filter}
          facets={model.facets}
          projects={model.projects}
          onChange={model.setFilter}
          onReset={model.resetFilter}
        />

        {model.casesFailure !== null ? (
          <Notice
            tone="error"
            title={`案卷清单拉取失败：${model.casesFailure.title}`}
            requestId={model.casesFailure.requestId}
          >
            {model.casesFailure.detail}
          </Notice>
        ) : null}

        {model.casesPending ? (
          <Panel>
            <p className="text-ink-2">正在检索文献案卷清单……</p>
          </Panel>
        ) : null}

        {model.cases !== undefined && model.cases.length === 0 ? (
          <Panel>
            <p className="py-8 text-center text-ink-2">当前筛选条件下没有匹配的文献案卷记录。</p>
          </Panel>
        ) : null}

        {model.cases !== undefined && model.cases.length > 0 ? (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-start">
            <div className="min-w-0 lg:col-span-5">
              <ul aria-label="文献案卷清单" className="space-y-2.5">
                {model.cases.map((item) => {
                  const active = item.id === model.activeCaseId;
                  const sev = severityBadgeOf(item.severity);
                  const genre = intentGenreBadgeOf(item.intentGenre);
                  const phaseTransition = formatIntentPhaseTransition(
                    item.originIntent,
                    item.intentGenre,
                  );
                  const domains = resolveCaseBusinessDomains(item);
                  const verdict = feedbackVerdictBadgeOf(item.feedbackVerdict);
                  const projectName =
                    item.projectId !== null ? model.projectNames.get(item.projectId) : undefined;

                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        aria-pressed={active}
                        onClick={() => model.selectCase(item.id)}
                        className={
                          active
                            ? "w-full space-y-2 rounded-card border border-primary bg-brand-soft p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                            : "w-full space-y-2 rounded-card border border-border bg-card p-3.5 text-left transition-colors hover:bg-fill outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        }
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusBadge tone={sev.tone}>{sev.label}</StatusBadge>
                          {domains.length > 0 ? (
                            domains.map((dom) => (
                              <StatusBadge key={dom} tone="neutral">
                                {dom}
                              </StatusBadge>
                            ))
                          ) : (
                            <StatusBadge tone="neutral">
                              {formatBusinessDomainLabel(item.businessDomain)}
                            </StatusBadge>
                          )}
                          <StatusBadge tone={genre.tone}>{genre.label}</StatusBadge>
                          {phaseTransition !== null ? (
                            <StatusBadge tone="warn">相变：{phaseTransition}</StatusBadge>
                          ) : null}
                          {item.taxonomyOverridden ? (
                            <StatusBadge tone="ok">人工已校准</StatusBadge>
                          ) : null}
                          <StatusBadge tone={verdict.tone}>{verdict.label}</StatusBadge>
                          {projectName !== undefined ? (
                            <span className="text-caption font-medium text-ink-2">
                              {projectName}
                            </span>
                          ) : null}
                        </div>

                        <p className="break-words font-medium text-foreground">{item.title}</p>

                        <CaseObjectChips
                          mode="compact"
                          objects={item.objects}
                          projectNames={model.projectNames}
                        />

                        <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-ink-3">
                          <InlineCode className="max-w-full whitespace-normal break-all text-caption">
                            {item.caseKey}
                          </InlineCode>
                          <span className="font-mono">
                            {String(item.entryCount)} 条 · {formatLocalTime(item.lastActivityAt)}
                          </span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="min-w-0 lg:col-span-7">
              <CaseDetailPanel model={model} />
            </div>
          </div>
        ) : null}
      </PageBody>

      {model.isSystemAdmin && model.tokensOpen ? (
        <LiteratureTokensDrawer
          projects={model.projects}
          projectNames={model.projectNames}
          onClose={model.closeTokens}
          onSessionExpired={model.onSessionExpired}
        />
      ) : null}
    </>
  );
}
