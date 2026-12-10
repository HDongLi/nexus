import { Button, ItemList, Notice, Panel, SelectInput, StatusBadge } from "@nexus/ui-kit";
import { Inbox } from "lucide-react";
import { collectFeedbackSourceNodes } from "../../lib/face-bridge.ts";
import {
  EMPTY_FILTER,
  FEEDBACK_STATUSES,
  FEEDBACK_TYPES,
  STATUS_INFO,
  TYPE_LABELS,
  countBadges,
  filterActive,
} from "../../lib/feedback.ts";
import { displayNameOf } from "../../lib/projects.ts";
import { useBridgeStatus } from "../../lib/use-bridge-status.ts";
import type { FeedbackPageModel } from "../../lib/use-feedback.ts";
import { FeedbackRow } from "./feedback-row.tsx";

/** 顶部计数那条提示的标题（规格 FB-32、FB-40：取失败如实说）。 */
export const COUNTS_FAILED = "意见计数拉取失败";
/** 清单那条提示的标题。 */
export const LIST_FAILED = "意见清单拉取失败";
/** 工程名、提交人名的来源清单取失败时那两张卡的标题（审查 D-02）。 */
export const PROJECTS_FAILED = "工程清单拉取失败";
export const ACCOUNTS_FAILED = "账号清单拉取失败";

/**
 * 顶部的两个数（设计 11「页面」第一块，规格 FB-32）：「待分拣 N」「追问中 M」并排，零也照实显示；
 * 数是全池的，不随筛选变。还没取到说「正在取」，取失败如实说——不冒充零。
 */
export function FeedbackCountsPanel({ model }: { model: FeedbackPageModel }) {
  return (
    <Panel aria-label="意见计数">
      <div className="flex flex-wrap items-center gap-3">
        {model.counts !== undefined ? (
          countBadges(model.counts).map((badge) => (
            <StatusBadge key={badge.label} tone={badge.tone}>
              {badge.label}
            </StatusBadge>
          ))
        ) : model.countsFailure !== null ? (
          <Notice tone="error" title={COUNTS_FAILED} requestId={model.countsFailure.requestId}>
            {model.countsFailure.detail}
          </Notice>
        ) : (
          <p className="text-ink-2">正在取计数……</p>
        )}
        <p className="text-caption text-ink-3">两个数是全池的，不随筛选变。</p>
      </div>
    </Panel>
  );
}

/**
 * 筛选与清单（设计 11「页面」第二块，规格 FB-31、FB-40）：三个下拉（工程、状态、类型，各带「全部」）走接口的查询串；
 * 清单次序就是接口给的次序（新的在前），页面不排；点开一条在行里（FeedbackRow）。
 * 空态如实说：池子空、筛选后没有、取失败各是各的一句话——取失败不显示成「还没有」，还没取到才说「正在取」。
 */
export function FeedbackPool({ model }: { model: FeedbackPageModel }) {
  const { filter } = model;
  const bridge = useBridgeStatus();
  const items = model.list?.ok === true ? model.list.data.items : undefined;
  const projects = model.projects;
  const sourceNodes = collectFeedbackSourceNodes(
    bridge.status?.peerNodes,
    items,
    filter.sourceNode,
  );
  // 选中的工程已经删了（清单里没有它）：下拉里留一个写着「已删除」的项，别让选择凭空变回「全部」。
  const selectedGone =
    filter.projectId !== "" &&
    projects !== undefined &&
    !projects.some((project) => project.id === filter.projectId);

  return (
    <Panel title="意见池" icon={<Inbox />} aria-label="意见池">
      <div className="flex flex-wrap items-end gap-3">
        <div className="w-56 min-w-40">
          <SelectInput
            label="工程"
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
        </div>
        <div className="w-40">
          <SelectInput
            label="状态"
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
        </div>
        <div className="w-40">
          <SelectInput
            label="类型"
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
        <div className="w-44">
          <SelectInput
            label="来源节点"
            value={filter.sourceNode ?? ""}
            onChange={(event) =>
              model.setFilter((current) => ({ ...current, sourceNode: event.target.value }))
            }
          >
            <option value="">全部</option>
            <option value="local">本机</option>
            {sourceNodes.map((node) => (
              <option key={node} value={node}>
                {node}
              </option>
            ))}
          </SelectInput>
        </div>
        {filterActive(filter) ? (
          <Button variant="ghost" size="sm" onClick={() => model.setFilter(EMPTY_FILTER)}>
            清除筛选
          </Button>
        ) : null}
      </div>
      <div className="mt-4 space-y-3">
        {model.listFailure !== null ? (
          <Notice tone="error" title={LIST_FAILED} requestId={model.listFailure.requestId}>
            {model.listFailure.detail}
          </Notice>
        ) : null}
        {/* 工程名、提交人名取失败如实说（铁律 6；2026-12-03 审查 D-02：从前算了没画，行里只见一排「取不到」）。
            这两条不轮询，页头的「刷新」会重取它们。 */}
        {model.projectsFailure !== null ? (
          <Notice tone="error" title={PROJECTS_FAILED} requestId={model.projectsFailure.requestId}>
            {model.projectsFailure.detail}
            行里的工程名暂时显示成「（工程名取不到）」；点右上角的「刷新」重取。
          </Notice>
        ) : null}
        {model.accountsFailure !== null ? (
          <Notice tone="error" title={ACCOUNTS_FAILED} requestId={model.accountsFailure.requestId}>
            {model.accountsFailure.detail}
            行里的提交人暂时显示成「（提交人名取不到）」；点右上角的「刷新」重取。
          </Notice>
        ) : null}
        {model.listPending ? <p className="text-ink-2">正在取意见……</p> : null}
        {items !== undefined && items.length === 0 && !filterActive(filter) ? (
          <p className="text-ink-2">意见池是空的：还没有人提过意见。</p>
        ) : null}
        {items !== undefined && items.length === 0 && filterActive(filter) ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-ink-2">没有符合筛选的意见。</p>
            <Button variant="secondary" size="sm" onClick={() => model.setFilter(EMPTY_FILTER)}>
              清除筛选
            </Button>
          </div>
        ) : null}
        {items !== undefined && items.length > 0 ? (
          <ItemList aria-label="意见清单">
            {items.map((item) => (
              <FeedbackRow
                key={item.id}
                item={item}
                expanded={model.expanded[item.id] === true}
                onToggle={model.toggle}
                projects={projects}
                accounts={model.accounts}
                failure={model.failures[item.id]}
                hits={model.blockedHits[item.id]}
                armed={model.armedOf(item.id)}
                note={model.notes[item.id]}
                pending={model.pending?.id === item.id ? model.pending.action : undefined}
                onAction={model.runAction}
                onArm={model.onArm}
                onReset={model.onReset}
                onForget={model.forgetArmed}
              />
            ))}
          </ItemList>
        ) : null}
      </div>
    </Panel>
  );
}
