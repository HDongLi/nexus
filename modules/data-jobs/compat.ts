import type { JobKind, JobRow, JobStatus } from "./schema.ts";

/**
 * 兼容面这一层翻译里纯函数的那一半（设计 09「翻译层怎么翻」，2026-12-03 T-0089；规格 DJ-64、DJ-66、DJ-22 到 DJ-24）：
 * 行翻成清单条目、进度、状态码的对照、ts 的拼法、业务参数的剥键。表驱动的单元测试钉住（compat.test.ts）。
 * 成功体和状态码一字不差（规格「外部契约（兼容）」），多的键可以有、少的和改名的不行（DJ-64）。
 */

/** 兼容面的 status 五值：收件中不单列，算 queued。 */
export type CompatStatus = "queued" | "running" | "done" | "failed" | "canceled";
/** progress.phase 六值。 */
export type CompatPhase = "receiving" | "queued" | "ingesting" | "exporting" | "done" | "ready";

export function compatStatus(status: JobStatus): CompatStatus {
  return status === "receiving" ? "queued" : status;
}

/**
 * phase：导入——收件中 receiving、排队 queued、在跑 ingesting、完成 done；导出——排队、在跑、失败都是 exporting，完成 ready；
 * 导入失败或已取消的：没派出去过（startedAt 空）是 queued，派过是 ingesting。已取消的导出也是 exporting（没有成品可取）。
 */
export function compatPhase(kind: JobKind, status: JobStatus, startedAt: Date | null): CompatPhase {
  if (kind === "export") return status === "done" ? "ready" : "exporting";
  switch (status) {
    case "receiving":
      return "receiving";
    case "queued":
      return "queued";
    case "running":
      return "ingesting";
    case "done":
      return "done";
    default:
      return startedAt === null ? "queued" : "ingesting";
  }
}

/** progress：导入是已收和申报；导出只在完成时有数（都是成品大小），否则都是 0。 */
export function compatProgress(
  kind: JobKind,
  status: JobStatus,
  size: number,
  declaredBytes: number,
  startedAt: Date | null,
): { phase: CompatPhase; done: number; total: number } {
  const phase = compatPhase(kind, status, startedAt);
  if (kind === "ingest") return { phase, done: size, total: declaredBytes };
  return { phase, done: status === "done" ? size : 0, total: status === "done" ? size : 0 };
}

/** error、note 是人话：reason 非空且状态是失败进 error；其余带原因的场合（已取消、重新排队）进 note；没有是空串。 */
export function compatErrorNote(
  status: JobStatus,
  reason: string,
): { error: string; note: string } {
  if (reason === "") return { error: "", note: "" };
  return status === "failed" ? { error: reason, note: "" } : { error: "", note: reason };
}

const pad = (value: number): string => String(value).padStart(2, "0");

/**
 * ts 是 `YYYY-MM-DD HH:MM:SS`，取平台进程的本地时间（设计 09 裁决 6：和旧系统在同一台机器上时逐字相同；
 * 接入说明里写一句「这是平台所在机器的本地时间」）。
 */
export function localTimestamp(date: Date): string {
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 清单条目恰好十个键。app 是工程的短名；工程已经删了（短名问不到）是空串。 */
export interface CompatEntry {
  id: number;
  ts: string;
  app: string;
  filename: string;
  kind: JobKind;
  size: number;
  status: CompatStatus;
  progress: { phase: CompatPhase; done: number; total: number };
  error: string;
  note: string;
}

export function toCompatEntry(row: JobRow, app: string): CompatEntry {
  return {
    id: row.seq,
    ts: localTimestamp(row.createdAt),
    app,
    filename: row.filename,
    kind: row.kind,
    size: row.size,
    status: compatStatus(row.status),
    progress: compatProgress(row.kind, row.status, row.size, row.declaredBytes, row.startedAt),
    ...compatErrorNote(row.status, row.reason),
  };
}

/** 业务参数里平台定的两个键剥掉（规格 DJ-27），其余原样并入。 */
export function stripPlatformKeys(params: Record<string, unknown>): Record<string, unknown> {
  const { out_path: _path, filename: _name, ...rest } = params;
  return rest;
}
