import {
  Button,
  DescriptionDetail,
  DescriptionList,
  DescriptionTerm,
  InlineCode,
  StatusBadge,
  buttonClass,
} from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import type { ProjectTopologyNode, TopologyDrawerTab } from "../../lib/agent-topology.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface TopologyProjectSummaryProps {
  node: ProjectTopologyNode;
  onSwitchTab: (tab: TopologyDrawerTab) => void;
}

/**
 * 右侧编排抽屉选中自动物化工程叶子节点（`project:<id>`）时的只读运行态摘要与快捷跳转
 * （2026-12-11 T-0130，设计 §2.1 & §5.3）。
 */
export function TopologyProjectSummary({ node, onSwitchTab }: TopologyProjectSummaryProps) {
  return (
    <div className="space-y-4">
      <div className="space-y-2 rounded-card border border-border bg-fill p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone="ok">自动物化工程叶子</StatusBadge>
          <InlineCode className="text-caption">L{String(node.level)}</InlineCode>
        </div>
        <p className="text-ink-2">
          该节点由平台在册工程实时物化（0
          拓扑表行），随工程新建与删除即时同步，不可直接作为职能节点删改。
        </p>
      </div>

      <DescriptionList>
        <DescriptionTerm>工程名称 / 短名</DescriptionTerm>
        <DescriptionDetail>
          {node.name}（<InlineCode>{node.slug}</InlineCode>）
        </DescriptionDetail>
        <DescriptionTerm>门户业务域</DescriptionTerm>
        <DescriptionDetail>
          {node.domainCategory !== "" ? node.domainCategory : "未分组工程"}
        </DescriptionDetail>
        <DescriptionTerm>队列与追溯态势</DescriptionTerm>
        <DescriptionDetail>
          在途队列 {String(node.openQueueCount)} · 在途追溯 {String(node.activeStalkerCount)} ·
          待接球 {String(node.pendingBallCount)} · 超期违约 {String(node.overdueCount)}
        </DescriptionDetail>
        <DescriptionTerm>最近同步时间</DescriptionTerm>
        <DescriptionDetail className="font-mono text-caption">
          {formatLocalTime(node.updatedAt)}
        </DescriptionDetail>
      </DescriptionList>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Link
          to="/dev"
          search={{ project: node.projectId }}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          前往工程工作台
        </Link>
        <Link to="/stalker" className={buttonClass({ variant: "secondary", size: "sm" })}>
          前往待我接球
        </Link>
        <Button variant="secondary" size="sm" onClick={() => onSwitchTab("edges")}>
          编排连线
        </Button>
        <Button variant="secondary" size="sm" onClick={() => onSwitchTab("dispatch")}>
          向此工程派单
        </Button>
      </div>
    </div>
  );
}
