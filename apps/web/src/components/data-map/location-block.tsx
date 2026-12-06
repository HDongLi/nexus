import { InlineCode, StatusBadge } from "@nexus/ui-kit";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import {
  auditReasonText,
  backupInfo,
  declarationInfo,
  deploySummary,
  formatBytes,
  measureLine,
  type DataLocation,
} from "../../lib/data-map.ts";
import { PathRows } from "./path-rows.tsx";

export interface LocationBlockProps {
  location: DataLocation;
}

/** 审计警示行：有不在代码里的大目录时点开看目录名、体积和后果那一句（规格 DM-42、DM-64）。 */
function AuditSection({ audit }: { audit: DataLocation["audit"] }) {
  const [open, setOpen] = useState(false);
  if (audit.findings.length === 0 && audit.reason === "") return null;
  return (
    <div className="space-y-2">
      {audit.findings.length > 0 ? (
        <div className="rounded-control border border-warning/30 bg-warning/8 px-3 py-2">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
            className="flex w-full items-center justify-between gap-2 text-left text-ui font-medium text-warning outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <span>有 {String(audit.findings.length)} 个不在代码里的大目录</span>
            {open ? (
              <ChevronUp aria-hidden="true" className="size-4 shrink-0" />
            ) : (
              <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
            )}
          </button>
          {open ? (
            <div className="mt-2 space-y-2 border-t border-warning/20 pt-2">
              <ul className="space-y-1">
                {audit.findings.map((finding) => (
                  <li
                    key={finding.name}
                    className="flex flex-wrap items-center justify-between gap-2 text-caption"
                  >
                    <InlineCode>{finding.name}</InlineCode>
                    <span className="font-mono tabular-nums text-foreground">
                      {formatBytes(finding.sizeBytes)}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="text-caption text-ink-2">
                这些目录不在代码里，是运行时长出来的；下一次发布不会带过去。
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
      {audit.reason !== "" ? (
        <p className="text-caption text-warning">{auditReasonText(audit.reason)}</p>
      ) : null}
    </div>
  );
}

/**
 * 一个落点块（设计 13「数据地图页」，规格 DM-61，2026-12-06 T-0098）：
 * 服务器名与状态徽标、发成提交、量于何时或连不上提示、声明那一句、路径表、审计发现、备份一行。
 */
export function LocationBlock({ location }: LocationBlockProps) {
  const deployed = deploySummary(location);
  const measured = measureLine(location);
  const decl = declarationInfo(location.declaration);
  const backup = backupInfo(location.backup);

  return (
    <li className="space-y-2.5 rounded-card border border-border px-4 py-3">
      {/* 第一行：服务器名、权威库/已停用标记、发成的提交与时间 */}
      <div className="flex flex-col gap-1 md:flex-row md:items-center md:justify-between md:gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ui font-medium text-foreground">{location.serverName}</span>
          {location.isAuthority ? <StatusBadge tone="ok">权威库</StatusBadge> : null}
          {!location.enabled ? <StatusBadge tone="neutral">已停用</StatusBadge> : null}
        </div>
        <span
          title={location.deployedCommit !== "" ? location.deployedCommit : undefined}
          className="font-mono text-caption tabular-nums text-ink-3"
        >
          {deployed.text}
        </span>
      </div>

      {/* 第二行：量于何时，或没量到的原因（连不上时带「以下是 X 前量到的」，保留路径表） */}
      <p
        className={
          measured.tone === "warn" ? "text-caption text-warning" : "text-caption text-ink-3"
        }
      >
        {measured.text}
      </p>

      {/* 声明那一句（deployed 且有路径时不画） */}
      {decl !== null ? (
        <p
          className={
            decl.tone === "fail"
              ? "text-ui text-destructive"
              : decl.tone === "warn"
                ? "text-ui text-warning"
                : "text-ui text-ink-2"
          }
        >
          {decl.text}
        </p>
      ) : null}

      {/* 路径表：就算本轮连不上，上一轮量到的路径也照旧留着（DM-35） */}
      {location.paths.length > 0 ? (
        <PathRows paths={location.paths} declared={location.declaration.paths} />
      ) : null}

      {/* 审计发现与没量成原因 */}
      <AuditSection audit={location.audit} />

      {/* 备份一行（DM-50、DM-51） */}
      <div className="space-y-1 pt-0.5 text-caption">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ink-3">备份</span>
          <StatusBadge tone={backup.tone}>{backup.text}</StatusBadge>
        </div>
        {backup.failedLine !== null ? (
          <p className="text-destructive">{backup.failedLine}</p>
        ) : null}
      </div>
    </li>
  );
}
