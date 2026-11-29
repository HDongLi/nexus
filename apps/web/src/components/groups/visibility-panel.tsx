import { ItemList, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { useState, type ReactNode } from "react";
import type { Explanation } from "../../lib/failure.ts";
import { PickRow } from "./pick-row.tsx";

/** 候选项：一行里要画的四样。 */
export interface VisibilityCandidate {
  id: string;
  letter: string;
  title: string;
  subtitle: string;
}

export interface VisibilityPanelProps {
  title: string;
  icon: ReactNode;
  /** 面板和清单的无障碍名；清单是「××加选清单」。 */
  label: string;
  /** 候选项：页面看得到的全部。还在取、或者取失败时是 undefined（失败本身在 loadFailure 里常显）。 */
  candidates: readonly VisibilityCandidate[] | undefined;
  /** 这个组现在看得见的全集；还在取、或者取失败时是 undefined。 */
  selectedIds: readonly string[] | undefined;
  /** 取候选项或已选集合的失败：常显在面板里。 */
  loadFailure: Explanation | null;
  /** 上一次提交的失败：常显在面板里，到下一次提交才换。 */
  submitFailure: Explanation | null;
  loading: boolean;
  loadingHint: string;
  /** 候选项一个都没有时的话。 */
  emptyHint: ReactNode;
  /** 页面把替换后的全集交给它（规格 G-28、RL-16）。提交在途时整张清单锁住。 */
  onSubmit: (ids: string[]) => Promise<void>;
}

/**
 * 「可见的工程」「可见的服务器」两块面板的通用件（设计 06a「页面」，2026-11-30 T-0050）：同一套加选清单——
 * 点一下加入或移出，页面把替换后的全集提交上去。认领是组的事，两块挨着放，只学一次。
 * 从组详情页里抽出来，是为了那个文件的 400 行上限：两处都用它，行数反而降。
 */
export function VisibilityPanel({
  title,
  icon,
  label,
  candidates,
  selectedIds,
  loadFailure,
  submitFailure,
  loading,
  loadingHint,
  emptyHint,
  onSubmit,
}: VisibilityPanelProps) {
  const [pending, setPending] = useState(false);

  const submit = async (ids: string[]): Promise<void> => {
    setPending(true);
    try {
      await onSubmit(ids);
    } finally {
      setPending(false);
    }
  };

  return (
    <Panel title={title} icon={icon} aria-label={label}>
      {submitFailure !== null ? (
        <Notice
          tone="error"
          title={submitFailure.title}
          requestId={submitFailure.requestId}
          className="mb-3"
        >
          {submitFailure.detail}
        </Notice>
      ) : null}
      {loadFailure !== null ? (
        <Notice tone="error" title={loadFailure.title} requestId={loadFailure.requestId}>
          {loadFailure.detail}
        </Notice>
      ) : null}
      {loading ? <p className="text-ink-2">{loadingHint}</p> : null}
      {candidates !== undefined && selectedIds !== undefined ? (
        candidates.length > 0 ? (
          <ItemList aria-label={label}>
            {candidates.map((candidate) => {
              const shown = selectedIds.includes(candidate.id);
              return (
                <PickRow
                  key={candidate.id}
                  letter={candidate.letter}
                  title={candidate.title}
                  subtitle={candidate.subtitle}
                  badge={shown ? <StatusBadge tone="ok">组内可见</StatusBadge> : null}
                  actionLabel={shown ? "移出" : "加入"}
                  disabled={pending}
                  onAction={() =>
                    submit(
                      shown
                        ? selectedIds.filter((id) => id !== candidate.id)
                        : [...selectedIds, candidate.id],
                    )
                  }
                />
              );
            })}
          </ItemList>
        ) : (
          <p className="text-ink-2">{emptyHint}</p>
        )
      ) : null}
    </Panel>
  );
}
