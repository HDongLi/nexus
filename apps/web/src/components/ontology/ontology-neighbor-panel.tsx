import { InlineCode, Notice, Panel, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, ArrowUpRight } from "lucide-react";
import type { Explanation } from "../../lib/failure.ts";
import {
  formatOntologyAttributes,
  ontologyLifecycleBadgeOf,
  ontologyObjectTypeLabel,
  ontologyRelationLabel,
  type OntologyNeighborEdge,
  type OntologyObjectDetail,
  type OntologyObjectType,
} from "../../lib/ontology.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface OntologyNeighborPanelProps {
  detail: OntologyObjectDetail | undefined;
  pending: boolean;
  failure: Explanation | null;
  onSelectNeighbor: (objectType: OntologyObjectType, objectId: string) => void;
}

function NeighborEdgeList({
  title,
  ariaLabel,
  direction,
  edges,
  onSelectNeighbor,
}: {
  title: string;
  ariaLabel: string;
  direction: "out" | "in";
  edges: readonly OntologyNeighborEdge[];
  onSelectNeighbor: (objectType: OntologyObjectType, objectId: string) => void;
}) {
  return (
    <section aria-label={ariaLabel} className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium text-foreground">{title}</h3>
        <span className="font-mono text-caption text-ink-3">{String(edges.length)} 条</span>
      </div>

      {edges.length === 0 ? (
        <p className="text-caption text-ink-2">暂无关联的{title}。</p>
      ) : (
        <ul className="space-y-2">
          {edges.map((edge) => {
            const edgeBadge = ontologyLifecycleBadgeOf(edge.lifecycleState);
            const neighborBadge = ontologyLifecycleBadgeOf(edge.neighbor.lifecycleState);
            return (
              <li key={`${edge.fromUri}|${edge.relation}|${edge.toUri}`}>
                <button
                  type="button"
                  onClick={() => onSelectNeighbor(edge.neighbor.objectType, edge.neighbor.objectId)}
                  className="w-full space-y-1.5 rounded-control border border-border bg-card p-3 text-left transition-colors hover:bg-fill outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 text-caption font-medium text-primary">
                        {direction === "out" ? (
                          <ArrowRight className="size-3.5 shrink-0" />
                        ) : (
                          <ArrowLeft className="size-3.5 shrink-0" />
                        )}
                        {ontologyRelationLabel(edge.relation)}
                      </span>
                      <InlineCode className="text-caption">{edge.relation}</InlineCode>
                      {edge.lifecycleState === "retired" ? (
                        <StatusBadge tone={edgeBadge.tone}>边已退役</StatusBadge>
                      ) : null}
                    </div>
                    <StatusBadge tone={neighborBadge.tone}>
                      {ontologyObjectTypeLabel(edge.neighbor.objectType)} · {neighborBadge.label}
                    </StatusBadge>
                  </div>

                  <p className="break-words font-medium text-foreground">{edge.neighbor.title}</p>
                  <InlineCode className="max-w-full whitespace-normal break-all text-caption">
                    {edge.neighbor.uri}
                  </InlineCode>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * 企业本体右侧对象详情、客观属性、一跳进出 O2O 关系可点击漫游与状态快照时间线面板
 * （2026-12-12 T-0138，设计 §6.2；严守休谟法则只呈现客观事实 Is）。
 */
export function OntologyNeighborPanel({
  detail,
  pending,
  failure,
  onSelectNeighbor,
}: OntologyNeighborPanelProps) {
  if (failure !== null) {
    return (
      <Panel aria-label="本体对象详情">
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      </Panel>
    );
  }

  if (pending && detail === undefined) {
    return (
      <Panel aria-label="本体对象详情">
        <p className="py-8 text-center text-ink-2">正在加载实体客观属性与一跳 O2O 邻接图……</p>
      </Panel>
    );
  }

  if (detail === undefined) {
    return (
      <Panel aria-label="本体对象详情">
        <p className="py-8 text-center text-ink-2">
          从左侧清单选择一条规范实体，查看客观属性、一跳 O2O 关系边与状态快照时间线。
        </p>
      </Panel>
    );
  }

  const { object, outgoingEdges, incomingEdges, snapshots } = detail;
  const lifecycle = ontologyLifecycleBadgeOf(object.lifecycleState);
  const attrList = formatOntologyAttributes(object.attributes);

  return (
    <Panel aria-label="本体对象详情">
      <div className="space-y-5">
        <div className="space-y-2.5 border-b border-border pb-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusBadge tone="neutral">
                  {ontologyObjectTypeLabel(object.objectType)}
                </StatusBadge>
                <StatusBadge tone={lifecycle.tone}>{lifecycle.label}</StatusBadge>
                <span className="font-mono text-caption text-ink-3">
                  事件 #{String(object.firstEventId)} → #{String(object.lastEventId)}
                </span>
              </div>
              <h2 className="break-words text-body font-semibold text-foreground">
                {object.title}
              </h2>
              <InlineCode className="max-w-full whitespace-normal break-all text-caption">
                {object.uri}
              </InlineCode>
              {object.subtitle !== "" ? (
                <p className="break-words text-ink-2">{object.subtitle}</p>
              ) : null}
            </div>

            <Link
              to="/literature"
              search={{ objectUri: object.uri }}
              className={buttonClass({ variant: "secondary", size: "sm" })}
            >
              <ArrowUpRight />
              前往文献馆查关联案卷
            </Link>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-ink-3">
            <span>首次物化 {formatLocalTime(object.createdAt)}</span>
            <span>最近变迁 {formatLocalTime(object.updatedAt)}</span>
          </div>
        </div>

        <section aria-label="客观属性事实" className="space-y-2">
          <h3 className="font-medium text-foreground">客观属性事实（纯 Is，零策略规则）</h3>
          {attrList.length === 0 ? (
            <p className="text-caption text-ink-2">该实体当前暂无额外结构化客观属性。</p>
          ) : (
            <dl className="grid grid-cols-1 gap-2 rounded-control border border-border bg-fill p-3 sm:grid-cols-2">
              {attrList.map((entry) => (
                <div key={entry.key} className="min-w-0 space-y-0.5">
                  <dt className="text-caption text-ink-3">{entry.label}</dt>
                  <dd className="break-all font-mono text-caption font-medium text-foreground">
                    {entry.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </section>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <NeighborEdgeList
            title="一跳出边（主动指向）"
            ariaLabel="一跳出边 O2O 关系"
            direction="out"
            edges={outgoingEdges}
            onSelectNeighbor={onSelectNeighbor}
          />
          <NeighborEdgeList
            title="一跳入边（被指向）"
            ariaLabel="一跳入边 O2O 关系"
            direction="in"
            edges={incomingEdges}
            onSelectNeighbor={onSelectNeighbor}
          />
        </div>

        <section aria-label="状态快照时间线" className="space-y-2 border-t border-border pt-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-medium text-foreground">不可篡改状态快照时间线</h3>
            <span className="font-mono text-caption text-ink-3">{String(snapshots.length)} 条</span>
          </div>
          {snapshots.length === 0 ? (
            <p className="text-caption text-ink-2">暂无状态变迁快照记录。</p>
          ) : (
            <ol className="space-y-2">
              {snapshots.map((snap) => {
                const snapBadge = ontologyLifecycleBadgeOf(snap.lifecycleState);
                return (
                  <li
                    key={snap.id}
                    className="space-y-1 rounded-control border border-border bg-fill p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusBadge tone={snapBadge.tone}>{snapBadge.label}</StatusBadge>
                        <InlineCode className="text-caption">{snap.eventType}</InlineCode>
                        <span className="font-mono text-caption text-ink-3">
                          #{String(snap.eventId)}
                        </span>
                      </div>
                      <time
                        dateTime={snap.occurredAt}
                        className="font-mono text-caption text-ink-3"
                      >
                        {formatLocalTime(snap.occurredAt)}
                      </time>
                    </div>
                    <p className="break-words text-ink-2">{snap.summary}</p>
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      </div>
    </Panel>
  );
}
