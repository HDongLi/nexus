import { ItemList, StatusBadge } from "@nexus/ui-kit";
import {
  projectLabel,
  recordInfo,
  recordProjectId,
  type InspectionRecord,
} from "../../lib/inspection.ts";
import type { Project } from "../../lib/projects.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { Block, type BlockProps } from "./inspection-block.tsx";

export interface InspectionRecentProps extends BlockProps {
  /** 工程清单，只用来把记录里的工程编号对成名字；还没到是 undefined（那就显示编号的前八位）。 */
  projects: readonly Project[] | undefined;
}

/** 空的如实说（设计 12「最近的记录」）：不显示成「正在取」。 */
export const EMPTY_TEXT = "还没有记录";

/**
 * 「安检」一栏的最近的记录（规格 IN-17，设计 12「最近的记录」，2026-12-03 T-0096）：四种各一个样子，自检的标出来。
 * 只有类型、次数、时刻和工程，没有正文——记录里本来就不带。窄窗口里徽章和文字自然折行。
 */
export function InspectionRecent({ status, placeholder, projects }: InspectionRecentProps) {
  return (
    <Block title="最近的记录" status={status} placeholder={placeholder}>
      {status === undefined ? null : status.recent.length === 0 ? (
        <p className="mt-2 text-ui text-ink-2">{EMPTY_TEXT}</p>
      ) : (
        <ItemList aria-label="安检记录" className="mt-2">
          {/* 记录没有编号：同一条记录靠「时刻加位次」当键。 */}
          {status.recent.map((record, index) => (
            <RecordRow key={`${record.at}:${String(index)}`} record={record} projects={projects} />
          ))}
        </ItemList>
      )}
    </Block>
  );
}

function RecordRow({
  record,
  projects,
}: {
  record: InspectionRecord;
  projects: readonly Project[] | undefined;
}) {
  const info = recordInfo(record);
  const projectId = recordProjectId(record);
  const meta = [
    projectId === undefined ? "" : `工程 ${projectLabel(projectId, projects)}`,
    formatLocalTime(record.at),
  ].filter((part) => part !== "");
  return (
    <li className="rounded-control px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <StatusBadge tone={info.tone} className="shrink-0">
          {info.label}
        </StatusBadge>
        <span className="text-ui text-foreground">{info.text}</span>
        <span className="text-caption text-ink-3 md:ml-auto">{meta.join(" · ")}</span>
      </div>
    </li>
  );
}
