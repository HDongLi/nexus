import { Button, ItemList, Notice, Panel, SelectInput } from "@nexus/ui-kit";
import { MessageSquareText } from "lucide-react";
import {
  EMPTY_FILTER,
  FEEDBACK_STATUSES,
  FEEDBACK_TYPES,
  STATUS_INFO,
  TYPE_LABELS,
  filterActive,
  filterMyFeedback,
} from "../../lib/my-feedback.ts";
import { displayNameOf } from "../../lib/projects.ts";
import type { MyFeedbackPageModel } from "../../lib/use-my-feedback.ts";
import { MyFeedbackRow } from "./my-feedback-row.tsx";

export const MY_LIST_FAILED = "我的意见拉取失败";

/**
 * 「我提交的意见」清单面板（2026-12-06，规格 FB-11..FB-15）：
 * 支持按工程、状态、类型在本地筛选，保持服务端返回的最新在前次序；
 * 首次加载失败不伪装成空态，后续刷新失败保留已有列表并在顶部常显 Notice（带请求号）。
 */
export function MyFeedbackList({ model }: { model: MyFeedbackPageModel }) {
  const { filter, items, projects } = model;
  const filtered = items === undefined ? undefined : filterMyFeedback(items, filter);
  const selectedGone =
    filter.projectId !== "" &&
    projects !== undefined &&
    !projects.some((project) => project.id === filter.projectId);

  return (
    <Panel title="我提交的意见" icon={<MessageSquareText />} aria-label="我提交的意见">
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <SelectInput
            label="筛选工程"
            value={filter.projectId}
            onChange={(event) =>
              model.setFilter((current) => ({ ...current, projectId: event.target.value }))
            }
          >
            <option value="">全部</option>
            {selectedGone ? <option value={filter.projectId}>（工程已删除）</option> : null}
            {projects?.map((project) => (
              <option key={project.id} value={project.id}>
                {displayNameOf(project)}
              </option>
            ))}
          </SelectInput>

          <SelectInput
            label="筛选状态"
            value={filter.status}
            onChange={(event) =>
              model.setFilter((current) => ({ ...current, status: event.target.value }))
            }
          >
            <option value="">全部</option>
            {FEEDBACK_STATUSES.map((status) => (
              <option key={status} value={status}>
                {STATUS_INFO[status].label}
              </option>
            ))}
          </SelectInput>

          <SelectInput
            label="筛选类型"
            value={filter.type}
            onChange={(event) =>
              model.setFilter((current) => ({ ...current, type: event.target.value }))
            }
          >
            <option value="">全部</option>
            {FEEDBACK_TYPES.map((type) => (
              <option key={type} value={type}>
                {TYPE_LABELS[type]}
              </option>
            ))}
          </SelectInput>
        </div>

        {filterActive(filter) ? (
          <div>
            <Button variant="ghost" size="sm" onClick={() => model.setFilter(EMPTY_FILTER)}>
              清除筛选
            </Button>
          </div>
        ) : null}

        {model.listFailure !== null ? (
          <Notice tone="error" title={MY_LIST_FAILED} requestId={model.listFailure.requestId}>
            {model.listFailure.detail}
          </Notice>
        ) : null}

        {model.listPending ? <p className="text-ink-2">正在取意见……</p> : null}

        {items !== undefined && items.length === 0 ? (
          <p className="text-ink-2">还没有意见：可以在上方提交问题、想法或咨询。</p>
        ) : null}

        {items !== undefined &&
        items.length > 0 &&
        filtered !== undefined &&
        filtered.length === 0 ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-ink-2">没有符合筛选的意见。</p>
            <Button variant="secondary" size="sm" onClick={() => model.setFilter(EMPTY_FILTER)}>
              清除筛选
            </Button>
          </div>
        ) : null}

        {filtered !== undefined && filtered.length > 0 ? (
          <ItemList aria-label="我的意见清单" className="space-y-2">
            {filtered.map((item) => (
              <MyFeedbackRow
                key={item.id}
                item={item}
                expanded={model.expanded[item.id] === true}
                onToggle={model.toggle}
                currentUserId={model.currentUserId}
                projects={projects}
                people={model.people}
                liking={model.likingId === item.id}
                replying={model.replyingId === item.id}
                failure={model.itemFailures[item.id]}
                notice={model.itemNotices[item.id]}
                onToggleLike={model.toggleLike}
                onReply={model.replyToItem}
              />
            ))}
          </ItemList>
        ) : null}
      </div>
    </Panel>
  );
}
