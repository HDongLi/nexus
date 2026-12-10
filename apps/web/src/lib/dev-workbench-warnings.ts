import { auditReasonText, backupInfo, kindMismatchLabel, type ProjectData } from "./data-map.ts";

/** 单个工程在数据地图上的异常/陈旧摘要（DW-05、DW-12；2026-12-10 T-0114 拆出守住单文件 ≤ 300 行）。 */
export interface ProjectDataWarningSummary {
  total: number;
  problemLocations: number;
  pathIssues: number;
  auditIssues: number;
  backupIssues: number;
  reasons: string[];
}

/**
 * 计算单个工程在 `/api/v1/data-map` 下的异常与陈旧告警摘要（DW-05、DW-12）。
 * 仅检查已启用的落点；未声明数据路径（missing/not_deployed）与未接入备份（null）不视作告警。
 */
export function projectDataWarningsOf(
  projectData: ProjectData | undefined,
  now: number = Date.now(),
): ProjectDataWarningSummary {
  const summary: ProjectDataWarningSummary = {
    total: 0,
    problemLocations: 0,
    pathIssues: 0,
    auditIssues: 0,
    backupIssues: 0,
    reasons: [],
  };
  if (projectData === undefined) return summary;

  for (const location of projectData.locations) {
    if (!location.enabled) continue;
    const prefix = location.serverName !== "" ? `${location.serverName}：` : "";

    if (location.problem !== "") {
      summary.problemLocations += 1;
      summary.reasons.push(`${prefix}${location.problem}`);
    }

    if (location.declaration.source === "invalid" || location.declaration.source === "unreadable") {
      summary.problemLocations += 1;
      const fallback =
        location.declaration.source === "invalid" ? "数据声明不合形" : "数据声明读不出来";
      summary.reasons.push(
        `${prefix}${location.declaration.reason !== "" ? location.declaration.reason : fallback}`,
      );
    }

    let locPathIssues = 0;
    for (const entry of location.paths) {
      if (
        entry.state === "missing" ||
        entry.state === "unreadable" ||
        kindMismatchLabel(entry) !== null
      ) {
        locPathIssues += 1;
      }
    }
    if (locPathIssues > 0) {
      summary.pathIssues += locPathIssues;
      summary.reasons.push(`${prefix}${String(locPathIssues)} 处数据路径异常或缺失`);
    }

    if (location.audit.findings.length > 0) {
      summary.auditIssues += location.audit.findings.length;
      summary.reasons.push(
        `${prefix}发现 ${String(location.audit.findings.length)} 个不在代码里的大目录`,
      );
    }
    if (location.audit.reason !== "") {
      summary.auditIssues += 1;
      summary.reasons.push(`${prefix}${auditReasonText(location.audit.reason)}`);
    }

    if (location.backup !== null) {
      const info = backupInfo(location.backup, now);
      if (info.tone === "warn") {
        summary.backupIssues += 1;
        summary.reasons.push(`${prefix}超过一天没有备份`);
      }
      if (info.failedLine !== null) {
        summary.backupIssues += 1;
        summary.reasons.push(`${prefix}${info.failedLine}`);
      }
    }
  }

  summary.total =
    summary.problemLocations + summary.pathIssues + summary.auditIssues + summary.backupIssues;
  return summary;
}
