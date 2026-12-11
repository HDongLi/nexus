import { InlineCode, Notice, StatusBadge } from "@nexus/ui-kit";
import type { Explanation } from "../../lib/failure.ts";
import {
  WHY_LAYER_DESCRIPTORS,
  severityBadgeOf,
  type LiteratureCaseWhy,
  type LiteratureEntry,
} from "../../lib/literature.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface CaseWhyPanelProps {
  why: LiteratureCaseWhy | undefined;
  pending: boolean;
  failure: Explanation | null;
}

function formatAttributePairs(attrs: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === "") continue;
    const text = typeof v === "object" ? JSON.stringify(v) : String(v);
    out.push(`${k}=${text.length > 80 ? `${text.slice(0, 77)}…` : text}`);
    if (out.length >= 6) break;
  }
  return out;
}

function WhyEntryItem({ entry }: { entry: LiteratureEntry }) {
  const sev = severityBadgeOf(entry.severity);
  const pairs = formatAttributePairs(entry.attributes);

  return (
    <li className="space-y-1.5 rounded-control border border-border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge tone={sev.tone}>{sev.label}</StatusBadge>
          <InlineCode className="text-caption">{entry.source}</InlineCode>
          <span className="font-mono text-caption text-ink-3">{entry.eventType}</span>
          {entry.redacted ? <StatusBadge tone="warn">已脱敏</StatusBadge> : null}
        </div>
        <time dateTime={entry.occurredAt} className="font-mono text-caption text-ink-3">
          {formatLocalTime(entry.occurredAt)}
        </time>
      </div>
      <p className="break-words font-medium text-foreground">{entry.title}</p>
      {entry.summary.trim() !== "" ? (
        <p className="break-words text-ink-2">{entry.summary}</p>
      ) : null}
      {pairs.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {pairs.map((pair) => (
            <InlineCode key={pair} className="max-w-full whitespace-normal break-all text-caption">
              {pair}
            </InlineCode>
          ))}
        </div>
      ) : null}
    </li>
  );
}

/**
 * 案卷 `/why` 四层因果溯源视图（2026-12-11 T-0122，设计 3A §4.2 & 3B §5.2）。
 * 纵向呈现 L1 触发信号 → L2 规则与熔断版本 → L3 球权与人工决策 → L4 回执与核销。
 */
export function CaseWhyPanel({ why, pending, failure }: CaseWhyPanelProps) {
  if (failure !== null) {
    return (
      <Notice
        tone="error"
        title={`因果溯源拉取失败：${failure.title}`}
        requestId={failure.requestId}
      >
        {failure.detail}
      </Notice>
    );
  }

  if (pending && why === undefined) {
    return <p className="text-ink-2">正在拼装案卷四层因果溯源证据链……</p>;
  }

  if (why === undefined) {
    return <p className="text-ink-2">暂无可展示的因果溯源数据。</p>;
  }

  return (
    <div aria-label="四层因果溯源视图" className="space-y-3">
      {WHY_LAYER_DESCRIPTORS.map((desc) => {
        const layerEntries = why.layers[desc.key];
        return (
          <section
            key={desc.layer}
            aria-label={desc.title}
            className="space-y-2.5 rounded-card border border-border bg-fill p-3.5"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h4 className="font-medium text-foreground">{desc.title}</h4>
                <p className="text-caption text-ink-2">{desc.subtitle}</p>
              </div>
              <span className="font-mono text-caption text-ink-3">
                {String(layerEntries.length)} 条记录
              </span>
            </div>

            {layerEntries.length === 0 ? (
              <p className="text-ink-2">本层尚未记录关联条目。</p>
            ) : (
              <ol className="space-y-2">
                {layerEntries.map((entry) => (
                  <WhyEntryItem key={entry.id} entry={entry} />
                ))}
              </ol>
            )}
          </section>
        );
      })}
    </div>
  );
}
