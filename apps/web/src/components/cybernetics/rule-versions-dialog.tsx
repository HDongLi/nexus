import { Button, Dialog, Notice, StatusBadge } from "@nexus/ui-kit";
import {
  summarizeRuleVersionSnapshot,
  type CyberneticsRuleVersion,
} from "../../lib/cybernetics.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface RuleVersionsDialogProps {
  ruleId: string;
  versions: readonly CyberneticsRuleVersion[];
  pending: boolean;
  failure: Explanation | null;
  onClose: () => void;
}

function summarizeSnapshotWithMode(snapshot: Record<string, unknown>): string {
  const base = summarizeRuleVersionSnapshot(snapshot);
  const cfg = snapshot.config;
  if (cfg !== null && typeof cfg === "object" && !Array.isArray(cfg)) {
    const mode = (cfg as Record<string, unknown>).mode;
    if (mode === "deny") return `${base} · 护栏模式：代码硬阻断`;
    if (mode === "require_approval") return `${base} · 护栏模式：需人工确认`;
  }
  return base;
}

/**
 * 控制芯核不可变规则版本历史抽屉（2026-12-12 T-0138 自 rules-panel 拆出以保持单文件 ≤ 260 行）。
 */
export function RuleVersionsDialog({
  ruleId,
  versions,
  pending,
  failure,
  onClose,
}: RuleVersionsDialogProps) {
  return (
    <Dialog
      title={`规则版本历史 · ${ruleId}`}
      description="每次修改启停、冷却秒数或护栏处置模式均递增版本号并固化不可变快照，供案卷 /why L2 溯源"
      onClose={onClose}
      className="my-0 mr-0 ml-auto max-h-dvh max-w-lg p-2 sm:p-4"
      footer={
        <Button variant="secondary" onClick={onClose}>
          关闭
        </Button>
      }
    >
      <div className="space-y-3">
        {failure !== null ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}

        {pending && versions.length === 0 ? (
          <p className="text-ink-2">正在加载规则版本历史……</p>
        ) : null}

        {versions.length > 0 ? (
          <ol aria-label="规则版本快照清单" className="space-y-2.5">
            {versions.map((ver) => (
              <li
                key={ver.version}
                className="space-y-1 rounded-card border border-border bg-card p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <StatusBadge tone="neutral">v{String(ver.version)}</StatusBadge>
                  <time dateTime={ver.createdAt} className="font-mono text-caption text-ink-3">
                    {formatLocalTime(ver.createdAt)}
                  </time>
                </div>
                <p className="break-words text-ink-2">{summarizeSnapshotWithMode(ver.snapshot)}</p>
              </li>
            ))}
          </ol>
        ) : null}
      </div>
    </Dialog>
  );
}
