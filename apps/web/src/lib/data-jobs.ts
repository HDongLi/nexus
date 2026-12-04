import type { paths } from "@nexus/api-client";
import type { Outcome } from "./api.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import { isProjectId, type ProjectDetail } from "./projects.ts";

type ListOk = NonNullable<
  paths["/api/v1/projects/{projectId}/data-jobs"]["get"]["responses"][200]
>["content"]["application/json"];
type CancelOk = NonNullable<
  paths["/api/v1/data-jobs/{dataJobId}/cancel"]["post"]["responses"][200]
>["content"]["application/json"];

/**
 * 数据页要用的形状和纯函数（设计 09「页面」，规格 DJ-77 到 DJ-80，2026-12-04 T-0090）。
 * 形状全部来自生成的契约（规格 DJ-77，铁律 2），这里不手写接口路径和类型；发请求在 use-data-jobs.ts。
 * 地址字面量只有一处：取走是直链，用生成的 paths 类型钉住（裁决 7）。
 */

/** 一条数据工单：恰好十五个键（规格「几样形状」）。没有的时间是 null，没有的串是空串。 */
export type DataJob = NonNullable<ListOk>["dataJobs"][number];
/** 清单接口的成功回体。 */
export type DataJobList = NonNullable<ListOk>;
/** 取消、重试共用的成功回体：动作之后的那一条。 */
export type DataJobActionOk = NonNullable<CancelOk>;

export type DataJobStatus = DataJob["status"];
export type DataJobKind = DataJob["kind"];

/** 轮询间隔 5 秒：工单的状态变了 5 秒内页面要跟着变（规格 DJ-80 的初值）。清单总在轮询。 */
export const POLL_MS = 5000;

/** 查询缓存键：清单按工程一条。 */
export const dataJobsKeys = {
  list: (projectId: string): string[] => ["data-jobs", projectId, "list"],
};

/** 导入、导出给人看的词（方向徽章）。 */
export const KIND_LABELS: Record<DataJobKind, string> = { ingest: "导入", export: "导出" };

/**
 * 六个状态给人看的一对：色和词（规格 DJ-78）。同队列页的口径（lib/queue.ts taskStatusInfo）：
 * 灰是还没轮到、也收了场；琥珀色是机器在干活（收件中、在跑）；红色是失败；绿色是完成。
 * 圆点不是唯一的提示，词说清楚（ui-kit StatusBadge 的约定）。
 */
export function jobStatusInfo(status: DataJobStatus): {
  tone: "ok" | "warn" | "fail" | "neutral";
  label: string;
} {
  switch (status) {
    case "receiving":
      return { tone: "warn", label: "收件中" };
    case "queued":
      return { tone: "neutral", label: "排队" };
    case "running":
      return { tone: "warn", label: "在跑" };
    case "done":
      return { tone: "ok", label: "完成" };
    case "failed":
      return { tone: "fail", label: "失败" };
    case "canceled":
      return { tone: "neutral", label: "已取消" };
  }
}

/** 在途：收件中、排队、在跑三种没收场的（设计 09「页面」的两块）。 */
export function isOpenJob(job: Pick<DataJob, "status">): boolean {
  return job.status === "receiving" || job.status === "queued" || job.status === "running";
}

/**
 * 清单分成「在途的」和「最近收场的」两块。次序不动：后端已经排好（在途的在前，其后已收场的新的在前），
 * 页面只按状态挑，不自己排（同队列页 splitTasks）。
 */
export function splitJobs(jobs: readonly DataJob[]): { open: DataJob[]; settled: DataJob[] } {
  const open: DataJob[] = [];
  const settled: DataJob[] = [];
  for (const job of jobs) {
    if (isOpenJob(job)) open.push(job);
    else settled.push(job);
  }
  return { open, settled };
}

/**
 * 字节数给人看的写法：B、KiB、MiB、GiB（按 1024 进位，设计 09「页面」的例子「已收 1.2 MiB，申报 3 MiB」）。
 * 一位小数，整的不带零头；不满 1 KiB 按字节说。
 */
export function formatDataSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ["KiB", "MiB", "GiB"] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)} ${units[unit]}`;
}

/**
 * 一行里「已收和申报」那一句（设计 09「页面」的「一行」）：
 * 导入——「已收 X」，申报了长度再加「，申报 Y」（申报是 0 就只说已收）；导出完成后是成品大小；
 * 导出没完成的没有数可说，回空串、这一行不画。
 */
export function jobBytesLine(
  job: Pick<DataJob, "kind" | "status" | "size" | "declaredBytes">,
): string {
  if (job.kind === "ingest") {
    const received = `已收 ${formatDataSize(job.size)}`;
    return job.declaredBytes > 0
      ? `${received}，申报 ${formatDataSize(job.declaredBytes)}`
      : received;
  }
  return job.status === "done" ? `成品 ${formatDataSize(job.size)}` : "";
}

/** 派给了哪台：派出去了（serverName 非空）才说；还没派或派不出去时回空串、不显示（设计 09「页面」）。 */
export function jobServerLine(job: Pick<DataJob, "serverName">): string {
  return job.serverName === "" ? "" : `派给了 ${job.serverName}`;
}

/** 一行里的几个时间：提交必有；收场有才列（设计 09「表」：收场时刻清扫从它起算，页面也显示它）。 */
export interface JobMoment {
  label: string;
  at: string;
}

export function jobMoments(job: Pick<DataJob, "createdAt" | "finishedAt">): JobMoment[] {
  const moments: JobMoment[] = [{ label: "提交", at: job.createdAt }];
  if (job.finishedAt !== null) moments.push({ label: "收场", at: job.finishedAt });
  return moments;
}

/** 第几次尝试：重试过的才说（attempt 大于 1），同队列页。 */
export function attemptLabel(job: Pick<DataJob, "attempt">): string {
  return job.attempt > 1 ? `第 ${String(job.attempt)} 次` : "";
}

export type DataJobAction = "cancel" | "retry";

/**
 * 一个状态下给哪些操作（设计 09「页面」的「取消」「重试」）：收件中、排队——取消；失败、已取消——重试；
 * 在跑和完成没有（在跑的取消不了，规格 DJ-37）。取消、重试都点一下（规格 DJ-79，裁决 5）。
 */
export function jobActions(job: Pick<DataJob, "status">): DataJobAction[] {
  switch (job.status) {
    case "receiving":
    case "queued":
      return ["cancel"];
    case "failed":
    case "canceled":
      return ["retry"];
    case "running":
    case "done":
      return [];
  }
}

/** 重试被拒（409 data_jobs_staging_gone）之后，那一行的「重试」旁边常显的一句（规格 DJ-78）。 */
export const STAGING_GONE_NOTE = "暂存已清理，请重新上传";

/** 「取走」只给已完成的导出（设计 09「页面」的「取走」；规格 DJ-29：别的取件回 409）。 */
export function offersDownload(job: Pick<DataJob, "kind" | "status">): boolean {
  return job.kind === "export" && job.status === "done";
}

/**
 * 把动作带回的那条工单写回清单（取消、重试成功把带回的那条直接画出来，不等下一次轮询）。
 * 已有的原位换掉，别的行一动不动；不在清单里的（比如已收场那一段被挤掉了）接在末尾——
 * 页面不排次序，这只是它落地的位置，真实的次序由紧跟着的一次重取来定（同队列页 upsertTask）。
 */
export function upsertJob(jobs: readonly DataJob[], job: DataJob): DataJob[] {
  if (jobs.some((row) => row.id === job.id))
    return jobs.map((row) => (row.id === job.id ? job : row));
  return [...jobs, job];
}

/**
 * 取走直链的地址模板，类型钉在生成的 paths 上：这条路由哪天从契约里改名或没了，这里编译不过
 * （同 lib/project-docs.ts 下载直链、api-client 里会话流地址的做法；设计 09「页面」的「取走是直链」，裁决 7）。
 */
type DownloadPath = {
  [K in keyof paths]: K extends `${string}/data-jobs/{dataJobId}/download` ? K : never;
}[keyof paths];
const DOWNLOAD_PATH: DownloadPath = "/api/v1/data-jobs/{dataJobId}/download";

/**
 * 取走的直链：`<a href>` 指向它，浏览器自己导航过去才带得上它的续传（`Range`），
 * 文件名由服务器的 Content-Disposition 给（中文名留得住，规格 DJ-32、DJ-78）。
 * 页面里只有这一处地址字面量（铁律 2 的例外，收在这一处并用类型钉住）。
 */
export function downloadUrl(dataJobId: string): string {
  return DOWNLOAD_PATH.replaceAll("{dataJobId}", encodeURIComponent(dataJobId));
}

/** 数据页的门：进得去、看不见、取失败、还在取。页面只管照着画（同队列页 queueGate）。 */
export type DataJobsGate =
  | { kind: "missing" }
  | { kind: "failed"; explanation: Explanation }
  | { kind: "pending" }
  | { kind: "ready"; project: ProjectDetail };

/**
 * 这个地址能不能进（看不见和不存在回同一个 404，规格 DJ-58；页面是同一张卡，同工程详情的口径）。
 * 不是编号的形状就不必等接口：地址栏里手滑的地址，按不存在处理。
 */
export function dataJobsGate(
  projectId: string,
  detail: Outcome<{ project: ProjectDetail }> | undefined,
): DataJobsGate {
  if (!isProjectId(projectId)) return { kind: "missing" };
  if (detail === undefined) return { kind: "pending" };
  if (detail.ok) return { kind: "ready", project: detail.data.project };
  if (detail.failure.code === "not_found") return { kind: "missing" };
  return { kind: "failed", explanation: explainFailure(detail.failure, detail.details) };
}
