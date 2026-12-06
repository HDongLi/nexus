import { InlineCode, StatusBadge } from "@nexus/ui-kit";
import {
  formatAgo,
  formatBytes,
  kindMismatchLabel,
  pathStateInfo,
  sidecarsLine,
  type DataPath,
  type DataState,
} from "../../lib/data-map.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface PathRowsProps {
  paths: readonly DataState[];
  declared: readonly DataPath[];
}

/**
 * 落点里声明路径的逐行展示（设计 13「数据地图页」，规格 DM-32、DM-61，2026-12-06 T-0098）。
 * 每条一行：路径、在不在或量不到（unreadable 带 reason）、体积（目录留空）、多久前改的、
 * 库文件侧车、和声明不一致的标记、声明里的用途说明。窄于 768 像素时折成上下排，不横向溢出。
 */
export function PathRows({ paths, declared }: PathRowsProps) {
  const noteByPath = new Map<string, string>();
  for (const item of declared) {
    if (item.note !== "") noteByPath.set(item.path, item.note);
  }
  return (
    <ul
      className="divide-y divide-border rounded-control border border-border"
      aria-label="数据路径"
    >
      {paths.map((entry, index) => {
        const state = pathStateInfo(entry.state);
        const mismatch = kindMismatchLabel(entry);
        const sidecars = sidecarsLine(entry.sidecars);
        const ago = formatAgo(entry.modifiedAt);
        const note = noteByPath.get(entry.path);
        const sizeText = !entry.isDir && entry.size !== null ? formatBytes(entry.size) : "";
        return (
          <li
            key={`${entry.path}:${String(index)}`}
            className="flex flex-col gap-1.5 px-3 py-2.5 md:flex-row md:items-start md:justify-between md:gap-4"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <InlineCode className="break-all whitespace-normal">{entry.path}</InlineCode>
                <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                {mismatch !== null ? <StatusBadge tone="warn">{mismatch}</StatusBadge> : null}
              </div>
              {entry.state === "unreadable" && entry.reason !== "" ? (
                <p className="text-caption text-warning">{entry.reason}</p>
              ) : null}
              {sidecars !== "" ? (
                <p className="font-mono text-caption tabular-nums text-ink-2">{sidecars}</p>
              ) : null}
              {note !== undefined ? <p className="text-caption text-ink-3">{note}</p> : null}
            </div>
            {sizeText !== "" || ago !== "" ? (
              <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-caption tabular-nums text-ink-2 md:flex-col md:items-end md:text-right">
                {sizeText !== "" ? <span className="font-mono">{sizeText}</span> : null}
                {ago !== "" ? (
                  <time
                    dateTime={entry.modifiedAt}
                    title={formatLocalTime(entry.modifiedAt)}
                    className="text-ink-3"
                  >
                    {ago}
                  </time>
                ) : null}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
