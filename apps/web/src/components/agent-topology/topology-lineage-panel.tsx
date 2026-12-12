import { InlineCode, Notice, StatusBadge } from "@nexus/ui-kit";
import { FUNCTIONAL_ROLE_LABELS, type TopologyLineage } from "../../lib/agent-topology.ts";
import type { Explanation } from "../../lib/failure.ts";

export interface TopologyLineagePanelProps {
  lineage: TopologyLineage | undefined;
  pending: boolean;
  failure: Explanation | null;
}

/**
 * 自顶向下继承规约链、`effectiveSkills`、`compiledCharter` 与横向协同节点共用展示面板
 * （2026-12-11 T-0130，设计 §3.1 & §5.3，供右侧编排抽屉与工程管理员只读血缘视图共用）。
 */
export function TopologyLineagePanel({ lineage, pending, failure }: TopologyLineagePanelProps) {
  if (failure !== null) {
    return (
      <Notice tone="error" title={failure.title} requestId={failure.requestId}>
        {failure.detail}
      </Notice>
    );
  }

  if (pending && lineage === undefined) {
    return <p className="text-ink-2">正在推导自顶向下继承规约血缘……</p>;
  }

  if (lineage === undefined) {
    return <p className="text-ink-2">请选择拓扑节点或所辖工程以查看继承规约血缘。</p>;
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="space-y-1.5 rounded-card border border-border bg-fill p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <InlineCode className="text-caption">L{String(lineage.level)}</InlineCode>
          <StatusBadge tone={lineage.enabled ? "ok" : "neutral"}>
            {lineage.kind === "project"
              ? "在册工程叶子"
              : lineage.functionalRole !== null
                ? FUNCTIONAL_ROLE_LABELS[lineage.functionalRole]
                : "职能节点"}
          </StatusBadge>
          {lineage.domainCategory !== "" ? (
            <span className="text-caption text-ink-3">业务域：{lineage.domainCategory}</span>
          ) : null}
        </div>
        <p className="break-words font-medium text-foreground">{lineage.name}</p>
      </div>

      <section aria-label="上级管辖祖先链" className="space-y-2">
        <h3 className="text-ui font-medium text-foreground">
          自顶向下上级祖先链（{String(lineage.ancestors.length)} 级已启用上级）
        </h3>
        {lineage.ancestors.length === 0 ? (
          <p className="text-ink-2">
            当前节点尚未挂载处于启用态的上级管辖职能节点，无额外上级传导规约。
          </p>
        ) : (
          <ol aria-label="自顶向下规约继承祖先链" className="space-y-2.5">
            {lineage.ancestors.map((anc) => (
              <li
                key={anc.nodeId}
                className="space-y-2 rounded-card border border-border bg-card p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <InlineCode className="text-caption">L{String(anc.level)}</InlineCode>
                    <StatusBadge tone="ok">
                      {FUNCTIONAL_ROLE_LABELS[anc.functionalRole]}
                    </StatusBadge>
                    <span className="font-medium text-foreground">{anc.name}</span>
                  </div>
                  <span className="text-caption text-ink-3">向上 {String(anc.distance)} 跳</span>
                </div>

                {anc.charterPrompt.trim() !== "" ? (
                  <p className="whitespace-pre-wrap break-words text-ink-2">{anc.charterPrompt}</p>
                ) : (
                  <p className="text-caption text-ink-2">该上级节点未填写文字宪章摘要。</p>
                )}

                {anc.inheritedSkills.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {anc.inheritedSkills.map((skill) => (
                      <InlineCode key={skill} className="text-caption">
                        {skill}
                      </InlineCode>
                    ))}
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section aria-label="生效继承能力标签" className="space-y-2">
        <h3 className="text-ui font-medium text-foreground">
          生效合并能力标签（{String(lineage.effectiveSkills.length)} 项）
        </h3>
        {lineage.effectiveSkills.length === 0 ? (
          <p className="text-ink-2">当前血缘链未声明公共能力标签。</p>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5">
            {lineage.effectiveSkills.map((skill) => (
              <InlineCode key={skill} className="text-caption">
                {skill}
              </InlineCode>
            ))}
          </div>
        )}
      </section>

      <section aria-label="合并编译后组织宪章规约" className="space-y-2">
        <h3 className="text-ui font-medium text-foreground">编译后生效组织宪章规约</h3>
        {lineage.compiledCharter.trim() === "" ? (
          <p className="text-ink-2">当前血缘链无生效上级文字宪章段落。</p>
        ) : (
          <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-card border border-border bg-fill p-3.5 font-mono text-caption text-foreground">
            {lineage.compiledCharter}
          </pre>
        )}
      </section>

      <section aria-label="横向平级协同节点" className="space-y-2">
        <h3 className="text-ui font-medium text-foreground">
          横向平级协同节点（{String(lineage.peerCollaborators.length)} 个）
        </h3>
        {lineage.peerCollaborators.length === 0 ? (
          <p className="text-ink-2">当前节点未挂载已启用的横向协同边。</p>
        ) : (
          <ul aria-label="横向协同节点清单" className="space-y-2">
            {lineage.peerCollaborators.map((peer) => (
              <li
                key={peer.edgeId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-card px-3.5 py-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{peer.name}</span>
                  <span className="text-caption text-ink-3">
                    {peer.functionalRole !== null
                      ? FUNCTIONAL_ROLE_LABELS[peer.functionalRole]
                      : "工程叶子"}
                  </span>
                </div>
                {peer.label !== "" ? (
                  <span className="text-caption text-ink-2">{peer.label}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
