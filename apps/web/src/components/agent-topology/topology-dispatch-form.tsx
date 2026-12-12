import { Button, Notice, SelectInput, TextArea, TextInput } from "@nexus/ui-kit";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  DISPATCH_PRIORITY_OPTIONS,
  EDGE_KIND_LABELS,
  FUNCTIONAL_ROLE_LABELS,
  formatAllowedSpeechActs,
  formatResponseSlaSeconds,
  resolveDispatchLink,
  resolveInheritedDispatchSla,
  type DispatchTopologyTaskInput,
  type TopologyDispatchResult,
  type TopologyEdge,
  type TopologyNode,
} from "../../lib/agent-topology.ts";
import type { Explanation } from "../../lib/failure.ts";
import {
  STALKER_STATE_LABELS,
  stalkerDirectionLabel,
  type StalkerMatrixState,
} from "../../lib/stalker.ts";
import { TopologyDispatchReceipt } from "./topology-dispatch-receipt.tsx";

export interface TopologyDispatchFormProps {
  selectedNode: TopologyNode | undefined;
  nodes: readonly TopologyNode[];
  edges: readonly TopologyEdge[];
  onDispatch: (
    body: DispatchTopologyTaskInput,
  ) => Promise<
    { ok: true; dispatch: TopologyDispatchResult } | { ok: false; failure: Explanation }
  >;
  onCloseDrawer: () => void;
}

const ALL_SPEECH_ACT_OPTIONS: readonly StalkerMatrixState[] = [
  "directive",
  "query",
  "opinion",
  "request",
  "pledge",
  "report",
  "declare",
];

function nodeLabel(node: TopologyNode): string {
  return node.kind === "functional"
    ? `${node.name}（${FUNCTIONAL_ROLE_LABELS[node.functionalRole]}）`
    : `${node.name}（工程叶子）`;
}

/**
 * 右侧编排抽屉「受控派单演练」页签：按拓扑边方向联动 `@nexus/stalker` 合法言行步与 `hop <= 3` 守卫
 * （2026-12-11 T-0130，设计 §3.2 & §5.3）。
 */
export function TopologyDispatchForm({
  selectedNode,
  nodes,
  edges,
  onDispatch,
  onCloseDrawer,
}: TopologyDispatchFormProps) {
  const [fromNodeId, setFromNodeId] = useState<string>(() => {
    if (selectedNode?.kind === "functional") return selectedNode.nodeId;
    const inbound =
      selectedNode !== undefined
        ? edges.find((e) => e.toNodeId === selectedNode.nodeId)
        : undefined;
    return inbound?.fromNodeId ?? "";
  });
  const [toNodeId, setToNodeId] = useState<string>(() => {
    if (selectedNode?.kind === "project") return selectedNode.nodeId;
    const outbound =
      selectedNode !== undefined
        ? edges.find((e) => e.fromNodeId === selectedNode.nodeId)
        : undefined;
    return outbound?.toNodeId ?? "";
  });
  const [speechAct, setSpeechAct] = useState<StalkerMatrixState>("directive");
  const [hopText, setHopText] = useState("1");
  const [deadlineText, setDeadlineText] = useState("");
  const [priority, setPriority] =
    useState<NonNullable<DispatchTopologyTaskInput["priority"]>>("normal");
  const [goalSummary, setGoalSummary] = useState("");
  const [goalError, setGoalError] = useState<string | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [receipt, setReceipt] = useState<TopologyDispatchResult | null>(null);

  const link = useMemo(
    () => resolveDispatchLink(edges, fromNodeId, toNodeId),
    [edges, fromNodeId, toNodeId],
  );
  const inheritedSla = useMemo(
    () => resolveInheritedDispatchSla(nodes, edges, toNodeId),
    [nodes, edges, toNodeId],
  );

  useEffect(() => {
    if (link !== null && !link.allowedSpeechActs.includes(speechAct)) {
      const firstAllowed = link.allowedSpeechActs[0];
      if (firstAllowed !== undefined) setSpeechAct(firstAllowed);
    }
  }, [link, speechAct]);

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setFailure(null);
    const trimmedGoal = goalSummary.trim();
    if (trimmedGoal === "") {
      setGoalError("请填写事项执行目标。");
      return;
    }
    setGoalError(undefined);
    const parsedHop = Number(hopText.trim());
    const hop = Number.isInteger(parsedHop) && parsedHop >= 1 && parsedHop <= 20 ? parsedHop : 1;
    const rawDeadline = deadlineText.trim();
    const parsedDeadline = rawDeadline === "" ? Number.NaN : Number(rawDeadline);
    const deadlineMinutes =
      Number.isInteger(parsedDeadline) && parsedDeadline >= 1 && parsedDeadline <= 10_080
        ? parsedDeadline
        : undefined;

    setSubmitting(true);
    const res = await onDispatch({
      fromNodeId,
      toNodeId,
      speechAct,
      hop,
      ...(deadlineMinutes === undefined ? {} : { deadlineMinutes }),
      priority,
      goalSummary: trimmedGoal,
    });
    setSubmitting(false);
    if (!res.ok) {
      setFailure(res.failure);
      return;
    }
    setReceipt(res.dispatch);
  };

  return (
    <div className="space-y-4">
      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}

      {receipt !== null ? (
        <TopologyDispatchReceipt receipt={receipt} onCloseDrawer={onCloseDrawer} />
      ) : null}

      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
        <SelectInput
          label="派单发起节点"
          value={fromNodeId}
          disabled={submitting}
          onChange={(e) => setFromNodeId(e.target.value)}
        >
          <option value="">请选择发起节点……</option>
          {nodes.map((node) => (
            <option key={node.nodeId} value={node.nodeId}>
              {nodeLabel(node)}
            </option>
          ))}
        </SelectInput>

        <SelectInput
          label="派单接收节点"
          value={toNodeId}
          disabled={submitting}
          onChange={(e) => setToNodeId(e.target.value)}
        >
          <option value="">请选择接收节点……</option>
          {nodes.map((node) => (
            <option key={node.nodeId} value={node.nodeId}>
              {nodeLabel(node)}
            </option>
          ))}
        </SelectInput>

        {fromNodeId !== "" && toNodeId !== "" ? (
          <div className="rounded-card border border-border bg-fill px-3.5 py-2.5 text-caption">
            {link !== null ? (
              <div className="space-y-1">
                <p className="font-medium text-foreground">
                  命中{EDGE_KIND_LABELS[link.edge.edgeKind]} · 推导方向：
                  {stalkerDirectionLabel(link.direction)}
                </p>
                <p className="text-ink-2">
                  合法言行步集合：{formatAllowedSpeechActs(link.allowedSpeechActs)}
                </p>
              </div>
            ) : (
              <p className="text-ink-2">
                两端节点之间尚无直接拓扑连线（提交将被后端以 409 缺少拓扑连线拦截）。
              </p>
            )}
          </div>
        ) : null}

        <SelectInput
          label="言行步（8×8 矩阵）"
          value={speechAct}
          disabled={submitting}
          onChange={(e) => setSpeechAct(e.target.value as StalkerMatrixState)}
        >
          {ALL_SPEECH_ACT_OPTIONS.map((act) => {
            const allowed = link === null || link.allowedSpeechActs.includes(act);
            return (
              <option key={act} value={act}>
                {STALKER_STATE_LABELS[act]} ({act}){allowed ? "" : " — 当前方向越权"}
              </option>
            );
          })}
        </SelectInput>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <TextInput
            label="跳数 hop（≤ 3）"
            type="number"
            min={1}
            max={20}
            value={hopText}
            disabled={submitting}
            onChange={(e) => setHopText(e.target.value)}
          />
          <TextInput
            label="死线（分钟）"
            type="number"
            min={1}
            max={10080}
            placeholder="留空继承 SLA"
            value={deadlineText}
            disabled={submitting}
            onChange={(e) => setDeadlineText(e.target.value)}
          />
          <SelectInput
            label="优先级"
            value={priority}
            disabled={submitting}
            onChange={(e) =>
              setPriority(e.target.value as NonNullable<DispatchTopologyTaskInput["priority"]>)
            }
          >
            {DISPATCH_PRIORITY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </SelectInput>
        </div>

        {deadlineText.trim() === "" && toNodeId !== "" ? (
          <p
            role="status"
            className="rounded-control border border-border bg-fill px-3 py-2 text-caption text-ink-2"
          >
            {inheritedSla !== null
              ? `未填显式死线：将自动继承${inheritedSla.inheritedFromSupervisor ? `直属督导岗位「${inheritedSla.sourceName}」` : `目标岗位「${inheritedSla.sourceName}」`}客观接球 SLA（${formatResponseSlaSeconds(inheritedSla.seconds)}）。`
              : "未填显式死线：目标岗位及直属督导上级未配置接球 SLA，将采用默认 30 分钟死线。"}
          </p>
        ) : null}

        <TextArea
          label="事项执行目标"
          rows={3}
          value={goalSummary}
          disabled={submitting}
          placeholder="填写具体任务目标；系统将自动合并目标节点的生效上级规约与能力标签后投递入队……"
          error={goalError}
          onChange={(e) => setGoalSummary(e.target.value)}
        />

        <Button type="submit" disabled={submitting || fromNodeId === "" || toNodeId === ""}>
          {submitting ? "正在编译规约并派发…" : "编译规约并派发任务"}
        </Button>
      </form>
    </div>
  );
}
