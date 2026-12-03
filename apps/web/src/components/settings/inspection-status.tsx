import { StatusBadge } from "@nexus/ui-kit";
import {
  gateBadge,
  lastUnansweredText,
  modelInfo,
  thresholdText,
  type InspectionStatus,
} from "../../lib/inspection.ts";
import { Block, type BlockProps } from "./inspection-block.tsx";

/**
 * 「安检」一栏的状态行（设计 12「页面」，2026-12-03 T-0096）：闸、模型层（徽章加补充的一句）、疑似线、最近一次没答上。
 * 句子和徽章的色都在 lib/inspection.ts 里算，这里只摆。窄窗口里整行自然折行，不横向滚动。
 */
export function InspectionStatusRow(props: BlockProps) {
  return (
    <Block title="状态" {...props}>
      {props.status === undefined ? null : <StatusLine status={props.status} />}
    </Block>
  );
}

function StatusLine({ status }: { status: InspectionStatus }) {
  const gate = gateBadge(status.config.enabled);
  const model = modelInfo(status.config.model, status.model);
  return (
    <div
      role="group"
      aria-label="安检状态行"
      className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-2"
    >
      <StatusBadge tone={gate.tone} className="shrink-0">
        {gate.label}
      </StatusBadge>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <StatusBadge tone={model.tone} className="shrink-0">
          模型层：{model.label}
        </StatusBadge>
        {model.note === "" ? null : <span className="text-ui text-ink-2">{model.note}</span>}
      </span>
      <span className="text-ui text-ink-2">{thresholdText(status.config.model.threshold)}</span>
      <span className="text-ui text-ink-2">{lastUnansweredText(status.model.lastUnanswered)}</span>
    </div>
  );
}
