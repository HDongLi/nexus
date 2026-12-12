import { Button, Notice, SelectInput, StatusBadge, TextArea, TextInput } from "@nexus/ui-kit";
import { GitBranch } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  STALKER_SUBITEM_KIND_OPTIONS,
  stalkerBallKindBadgeOf,
  stalkerExecutionStageBadgeOf,
  stalkerStateLabel,
  stalkerStateTone,
  type CreateStalkerSubitemBody,
  type StalkerItem,
  type StalkerSubitemKind,
} from "../../lib/stalker.ts";

export interface StalkerSubitemPanelProps {
  item: StalkerItem;
  parent: StalkerItem | null;
  subitems: readonly StalkerItem[];
  onSelectItem: (itemId: string) => void;
  onCreateSubitem: (
    parentItemId: string,
    body: CreateStalkerSubitemBody,
  ) => Promise<
    { ok: true; item: StalkerItem; parent: StalkerItem } | { ok: false; failure: Explanation }
  >;
  onSettleSubitem: (
    subitem: StalkerItem,
  ) => Promise<{ ok: true } | { ok: false; failure: Explanation }>;
}

/**
 * Stalker 详情抽屉父子并发嵌套事务树与行内派生子请示/子提问面板（2026-12-12 T-0138，设计 §3.3 & §6.2）。
 * 派生子单不消耗父单 `hopCount`，父单自动挂 `awaiting_child`；全部子单宣告封存后同事务自动唤醒父单。
 */
export function StalkerSubitemPanel({
  item,
  parent,
  subitems,
  onSelectItem,
  onCreateSubitem,
  onSettleSubitem,
}: StalkerSubitemPanelProps) {
  const [kind, setKind] = useState<StalkerSubitemKind>("request");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [creating, setCreating] = useState(false);
  const [settlingId, setSettlingId] = useState<string | null>(null);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const handleCreate = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const cleanTitle = title.trim();
    const cleanSummary = summary.trim();
    if (cleanTitle === "" || cleanSummary === "") {
      setFailure({ title: "请补全子单信息", detail: "子单标题与摘要说明均不能为空。" });
      return;
    }
    setCreating(true);
    setFailure(null);
    setNotice(null);
    const res = await onCreateSubitem(item.id, {
      kind,
      title: cleanTitle,
      summary: cleanSummary,
      idempotencyKey: `ui-sub:${item.id}:${String(Date.now())}`,
    });
    setCreating(false);
    if (!res.ok) {
      setFailure(res.failure);
      return;
    }
    setTitle("");
    setSummary("");
    setNotice(
      `已派生${kind === "request" ? "子请示" : "子提问"}「${res.item.title}」，父单已置为挂起等子单且跳数不变。`,
    );
  };

  const handleSettle = async (sub: StalkerItem): Promise<void> => {
    if (settlingId !== null) return;
    setSettlingId(sub.id);
    setFailure(null);
    setNotice(null);
    const res = await onSettleSubitem(sub);
    setSettlingId(null);
    if (!res.ok) {
      setFailure(res.failure);
      return;
    }
    setNotice(`子单「${sub.title}」已宣告办结；若无其余在途子单，父单执行阶段将自动唤醒恢复。`);
  };

  return (
    <section
      aria-label="父子嵌套事务树"
      className="space-y-3 rounded-control border border-border bg-fill p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <GitBranch className="size-4 shrink-0" />
          <span>父子并发事务树</span>
        </div>
        <span className="font-mono text-caption text-ink-3">子单 {String(subitems.length)} 项</span>
      </div>

      {parent !== null ? (
        <div className="space-y-1">
          <span className="block text-caption text-ink-3">所属父单</span>
          <button
            type="button"
            onClick={() => onSelectItem(parent.id)}
            className="flex w-full flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-card px-3 py-2 text-left transition-colors hover:bg-fill outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <span className="break-words font-medium text-foreground">{parent.title}</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusBadge tone={stalkerStateTone(parent)}>
                {stalkerStateLabel(parent.matrixState)}
              </StatusBadge>
              <StatusBadge tone={stalkerExecutionStageBadgeOf(parent.executionStage).tone}>
                {stalkerExecutionStageBadgeOf(parent.executionStage).label}
              </StatusBadge>
            </div>
          </button>
        </div>
      ) : null}

      {subitems.length > 0 ? (
        <ul aria-label="并发派生子单树" className="space-y-2">
          {subitems.map((sub) => {
            const role = stalkerBallKindBadgeOf(sub.ballKind);
            const stage = stalkerExecutionStageBadgeOf(sub.executionStage);
            return (
              <li
                key={sub.id}
                className="flex flex-col gap-2 rounded-control border border-border bg-card p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <button
                  type="button"
                  onClick={() => onSelectItem(sub.id)}
                  className="min-w-0 flex-1 space-y-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge tone={stalkerStateTone(sub)}>
                      {stalkerStateLabel(sub.matrixState)}
                    </StatusBadge>
                    <StatusBadge tone={role.tone}>{role.label}</StatusBadge>
                    <StatusBadge tone={stage.tone}>{stage.label}</StatusBadge>
                  </div>
                  <p className="break-words font-medium text-foreground">{sub.title}</p>
                </button>
                {!sub.isTerminal ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={settlingId !== null}
                    onClick={() => void handleSettle(sub)}
                  >
                    {settlingId === sub.id ? "办结中…" : "宣告办结"}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-caption text-ink-2">当前事项尚未派生并发子请示或子提问。</p>
      )}

      {notice !== null ? (
        <Notice tone="success" title="子事务状态已更新">
          {notice}
        </Notice>
      ) : null}

      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}

      {!item.isTerminal ? (
        <form
          aria-label="派生并发子单表单"
          onSubmit={(e) => void handleCreate(e)}
          className="space-y-2.5 border-t border-border pt-3"
        >
          <span className="block text-caption font-medium text-ink-3">
            行内派生子请示 / 子提问（不消耗父单跳数）
          </span>
          <SelectInput
            label="子单类型"
            value={kind}
            disabled={creating}
            onChange={(e) => setKind(e.target.value as StalkerSubitemKind)}
          >
            {STALKER_SUBITEM_KIND_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </SelectInput>
          <TextInput
            label="子单标题"
            placeholder="例如：请确认生产迁移回退窗口"
            autoComplete="off"
            disabled={creating}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <TextArea
            label="子单说明"
            rows={2}
            placeholder="填写子请示候选方案或子提问求证背景…"
            disabled={creating}
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
          />
          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={creating}>
              {creating ? "派生中…" : "派生子单"}
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}
