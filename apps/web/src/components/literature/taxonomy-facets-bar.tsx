import { Button, Panel } from "@nexus/ui-kit";
import {
  LITERATURE_INTENT_GENRE_OPTIONS,
  buildBusinessDomainFacetItems,
  formatActiveObjectAnchorSummary,
  type LiteratureFacets,
  type LiteratureFilter,
  type LiteratureIntentGenre,
} from "../../lib/literature.ts";

export interface TaxonomyFacetsBarProps {
  facets: LiteratureFacets | undefined;
  filter: LiteratureFilter;
  onSelectBusinessDomain: (businessDomain: string) => void;
  onSelectIntentGenre: (intentGenre: "" | LiteratureIntentGenre) => void;
  onClearObjectAnchor: () => void;
}

const ACTIVE_CHIP_CLASS =
  "inline-flex max-w-full items-center gap-1.5 rounded-control border border-primary bg-brand-soft px-3 py-1.5 text-ui font-medium text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
const IDLE_CHIP_CLASS =
  "inline-flex max-w-full items-center gap-1.5 rounded-control border border-border bg-card px-3 py-1.5 text-ui text-foreground transition-colors hover:bg-fill outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

/**
 * 文献馆顶部双层分面导航栏（2026-12-12 T-0126，设计 §5.1）：
 * 第一层按企业五大业务职能域（含自定义域与未归域）导航，第二层按五大变更意图题材筛选并呈现活跃 OCEL 对象锚点胶囊。
 */
export function TaxonomyFacetsBar({
  facets,
  filter,
  onSelectBusinessDomain,
  onSelectIntentGenre,
  onClearObjectAnchor,
}: TaxonomyFacetsBarProps) {
  const domainChips = buildBusinessDomainFacetItems(facets, filter.businessDomain);
  const totalCases = facets?.totalCases ?? 0;
  const activeUri = filter.objectUri.trim();
  const hasAnchor = filter.objectId.trim() !== "" || activeUri !== "";

  return (
    <Panel>
      <div className="space-y-3">
        <div role="region" aria-label="企业业务职能域导航" className="space-y-2">
          <span className="block text-caption font-medium text-ink-3">第一层 · 企业业务职能域</span>
          <div className="flex flex-wrap items-center gap-2">
            {domainChips.map((chip) => {
              const active = filter.businessDomain === chip.filterValue;
              return (
                <button
                  key={chip.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelectBusinessDomain(chip.filterValue)}
                  className={active ? ACTIVE_CHIP_CLASS : IDLE_CHIP_CLASS}
                >
                  <span className="break-all">{chip.label}</span>
                  <span
                    className={
                      active
                        ? "font-mono text-caption text-primary"
                        : "font-mono text-caption text-ink-3"
                    }
                  >
                    {String(chip.count)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2 border-t border-border pt-3">
          <span className="block text-caption font-medium text-ink-3">
            第二层 · 五大变更意图题材
          </span>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="变更意图题材筛选"
              className="flex flex-wrap items-center gap-2"
            >
              <button
                type="button"
                aria-pressed={filter.intentGenre === ""}
                onClick={() => onSelectIntentGenre("")}
                className={filter.intentGenre === "" ? ACTIVE_CHIP_CLASS : IDLE_CHIP_CLASS}
              >
                <span>全部题材</span>
                <span
                  className={
                    filter.intentGenre === ""
                      ? "font-mono text-caption text-primary"
                      : "font-mono text-caption text-ink-3"
                  }
                >
                  {String(totalCases)}
                </span>
              </button>

              {LITERATURE_INTENT_GENRE_OPTIONS.map((opt) => {
                const active = filter.intentGenre === opt.value;
                const count = facets?.byIntentGenre[opt.value] ?? 0;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onSelectIntentGenre(opt.value)}
                    className={active ? ACTIVE_CHIP_CLASS : IDLE_CHIP_CLASS}
                  >
                    <span>{opt.label}</span>
                    <span
                      className={
                        active
                          ? "font-mono text-caption text-primary"
                          : "font-mono text-caption text-ink-3"
                      }
                    >
                      {String(count)}
                    </span>
                  </button>
                );
              })}
            </div>

            {hasAnchor ? (
              <div
                role="status"
                aria-label="当前锚点筛选"
                className="flex max-w-full flex-wrap items-center gap-2 rounded-control border border-primary bg-brand-soft px-3 py-1.5 text-caption"
              >
                <span className="max-w-full break-all font-medium text-primary">
                  当前锚点筛选：
                  {activeUri !== "" ? activeUri : formatActiveObjectAnchorSummary(filter)}
                </span>
                <Button variant="secondary" size="sm" onClick={onClearObjectAnchor}>
                  清除锚点
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </Panel>
  );
}
