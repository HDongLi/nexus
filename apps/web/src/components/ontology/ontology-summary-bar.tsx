import { Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { Waypoints } from "lucide-react";
import type { Explanation } from "../../lib/failure.ts";
import {
  ONTOLOGY_OBJECT_TYPE_OPTIONS,
  ONTOLOGY_RELATION_OPTIONS,
  type OntologyObjectType,
  type OntologyRelation,
  type OntologySummary,
} from "../../lib/ontology.ts";

export interface OntologySummaryBarProps {
  summary: OntologySummary | undefined;
  pending: boolean;
  failure: Explanation | null;
  activeObjectType: "" | OntologyObjectType;
  activeRelation: "" | OntologyRelation;
  onToggleObjectType: (objectType: OntologyObjectType) => void;
  onToggleRelation: (relation: OntologyRelation) => void;
}

const ACTIVE_CHIP =
  "inline-flex max-w-full items-center gap-1.5 rounded-control border border-primary bg-brand-soft px-2.5 py-1 text-caption font-medium text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
const IDLE_CHIP =
  "inline-flex max-w-full items-center gap-1.5 rounded-control border border-border bg-card px-2.5 py-1 text-caption text-foreground transition-colors hover:bg-fill outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

/**
 * 企业纯粹客观本体顶部规模与六类 O2O 关系谓词分布摘要栏（2026-12-12 T-0138，设计 §6.2）。
 * 点击实体类型或关系谓词芯片可直接联动筛选下方 `nx://<type>/<id>` 清单。
 */
export function OntologySummaryBar({
  summary,
  pending,
  failure,
  activeObjectType,
  activeRelation,
  onToggleObjectType,
  onToggleRelation,
}: OntologySummaryBarProps) {
  return (
    <Panel
      title="客观本体规模与 O2O 关系分布"
      icon={<Waypoints />}
      aria-label="本体规模与关系分布摘要"
      actions={
        summary !== undefined ? (
          <StatusBadge tone="neutral">游标事件 #{String(summary.lastProjectedEventId)}</StatusBadge>
        ) : null
      }
    >
      <div className="space-y-4">
        {failure !== null ? (
          <Notice
            tone="error"
            title={`本体摘要拉取失败：${failure.title}`}
            requestId={failure.requestId}
          >
            {failure.detail}
          </Notice>
        ) : null}

        {pending && summary === undefined ? (
          <p className="text-ink-2">正在统计企业客观本体实体规模与 O2O 关系图分布……</p>
        ) : null}

        {summary !== undefined ? (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-control border border-border bg-fill p-3">
                <span className="block text-caption text-ink-3">延续体总对象</span>
                <span className="font-mono text-body font-semibold text-foreground">
                  {String(summary.totalObjects)}
                </span>
              </div>
              <div className="rounded-control border border-border bg-fill p-3">
                <span className="block text-caption text-ink-3">活跃延续体</span>
                <span className="font-mono text-body font-semibold text-success">
                  {String(summary.activeObjects)}
                </span>
              </div>
              <div className="rounded-control border border-border bg-fill p-3">
                <span className="block text-caption text-ink-3">已退役延续体</span>
                <span className="font-mono text-body font-semibold text-ink-2">
                  {String(summary.retiredObjects)}
                </span>
              </div>
              <div className="rounded-control border border-border bg-fill p-3">
                <span className="block text-caption text-ink-3">活跃 O2O 关系边</span>
                <span className="font-mono text-body font-semibold text-foreground">
                  {String(summary.totalActiveEdges)}
                </span>
              </div>
            </div>

            <div className="space-y-2 border-t border-border pt-3">
              <span className="block text-caption font-medium text-ink-3">
                六类 O2O 语义关系谓词分布（点选按关系筛选）
              </span>
              <div
                role="group"
                aria-label="O2O 关系谓词分布"
                className="flex flex-wrap items-center gap-2"
              >
                {ONTOLOGY_RELATION_OPTIONS.map((opt) => {
                  const active = activeRelation === opt.value;
                  const count = summary.byRelation[opt.value];
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onToggleRelation(opt.value)}
                      className={active ? ACTIVE_CHIP : IDLE_CHIP}
                    >
                      <span>{opt.label}</span>
                      <span className="font-mono text-ink-3">{opt.value}</span>
                      <span className={active ? "font-mono text-primary" : "font-mono text-ink-3"}>
                        {String(count)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2 border-t border-border pt-3">
              <span className="block text-caption font-medium text-ink-3">
                十类规范实体分布（活跃 / 已退役）
              </span>
              <div
                role="group"
                aria-label="规范实体类型分布"
                className="flex flex-wrap items-center gap-2"
              >
                {ONTOLOGY_OBJECT_TYPE_OPTIONS.map((opt) => {
                  const active = activeObjectType === opt.value;
                  const bucket = summary.byObjectType[opt.value];
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onToggleObjectType(opt.value)}
                      className={active ? ACTIVE_CHIP : IDLE_CHIP}
                    >
                      <span>{opt.label}</span>
                      <span className={active ? "font-mono text-primary" : "font-mono text-ink-3"}>
                        {String(bucket.active)}/{String(bucket.retired)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        ) : null}
      </div>
    </Panel>
  );
}
