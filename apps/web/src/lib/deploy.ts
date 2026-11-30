import type { paths } from "@nexus/api-client";
import { api, callApi, type Outcome } from "./api.ts";
import { formatLocalTime } from "./time.ts";

type BindingsOk = NonNullable<
  paths["/api/v1/bindings"]["get"]["responses"][200]
>["content"]["application/json"];
type ReleasePageOk = NonNullable<
  paths["/api/v1/releases"]["get"]["responses"][200]
>["content"]["application/json"];
type ReleaseOk = NonNullable<
  paths["/api/v1/releases/{releaseId}"]["get"]["responses"][200]
>["content"]["application/json"];
type ReleaseLogOk = NonNullable<
  paths["/api/v1/releases/{releaseId}/log"]["get"]["responses"][200]
>["content"]["application/json"];
type PreflightOk = NonNullable<
  paths["/api/v1/bindings/{bindingId}/releases/preflight"]["get"]["responses"][200]
>["content"]["application/json"];
type StartedOk = NonNullable<
  paths["/api/v1/bindings/{bindingId}/releases"]["post"]["responses"][202]
>["content"]["application/json"];

/**
 * 服务器页上发布那一半的展示逻辑（设计 06b「页面」，2026-11-30 T-0053）：形状全部来自生成的契约（规格 RL-64），
 * 这里不手写接口路径和类型。上半段是类型、缓存键和取数；下半段是纯函数，单元测试表驱动（deploy.test.ts）。
 * 取数的钩子在 use-deploy-data.ts，页面的拼装在 use-servers-page.ts，节拍（多久重取一次）在 deploy-poll.ts。
 */

/**
 * 一条绑定：恰好十六个键（规格 RL-22；2026-11-30 勘误后加了 lastHealthyAt，同日真机实弹后又加 deployedVersion——
 * 发成那一刻健康检查读到的自报版本）。
 */
export type Binding = NonNullable<BindingsOk>["bindings"][number];
export type BindingList = NonNullable<BindingsOk>;
/** 健康七态（规格 RL-29）。 */
export type Health = Binding["health"];

/** 一条发布记录：恰好十四个键（规格 RL-48）。 */
export type Release = NonNullable<ReleasePageOk>["releases"][number];
export type ReleasePage = NonNullable<ReleasePageOk>;
/** 发布记录加七步（规格 RL-47）。 */
export type ReleaseDetail = NonNullable<ReleaseOk>["release"];
export type ReleaseBody = NonNullable<ReleaseOk>;
export type ReleaseStep = ReleaseDetail["steps"][number];
export type StepName = Release["step"];
export type StepStatus = ReleaseStep["status"];
export type ReleaseStatus = Release["status"];
export type ReleaseTrigger = Release["trigger"];
export type ReleaseLogPage = NonNullable<ReleaseLogOk>;
export type ReleaseLogLine = ReleaseLogPage["lines"][number];
/** 预检：恰好七个键（规格 RL-35）。 */
export type Preflight = NonNullable<PreflightOk>["preflight"];
export type PreflightBody = NonNullable<PreflightOk>;
export type PreflightReason = Preflight["reasons"][number];
export type PreflightMode = "release" | "rollback";
/** 发起（或回退）回了 202：带上那条在跑的发布记录。 */
export type StartedRelease = NonNullable<StartedOk>["release"];

/** 三种取值共用的四色（同 ui-kit StatusBadge 的 tone）。 */
export type Tone = "ok" | "fail" | "warn" | "neutral";

// ---- 缓存键（节拍的常量和函数在 deploy-poll.ts）----

/** 绑定清单：服务器页 5 秒一轮（规格 RL-68：健康和待发布 5 秒内跟上）。 */
export const bindingsKey: string[] = ["deploy", "bindings"];
/** 在途的发布：进度区「没人点过发布时自动盯上最早的那条」靠它。 */
export const runningReleasesKey: string[] = ["deploy", "releases", "running"];
/** 一条发布记录（带七步）：进度区盯着时 2 秒一轮；绑定行「上一次发布的结果」也读它。 */
export const releaseKey = (releaseId: string): string[] => ["deploy", "release", releaseId];
/** 一条发布的日志，从 after 之后的那一页。 */
export const releaseLogKey = (releaseId: string, after: number): string[] => [
  "deploy",
  "release-log",
  releaseId,
  String(after),
];
export const preflightKey = (bindingId: string, mode: PreflightMode): string[] => [
  "deploy",
  "preflight",
  bindingId,
  mode,
];
export const historyKey = (filter: ReleaseFilter, cursor: string): string[] => [
  "deploy",
  "history",
  filter.projectId,
  filter.serverId,
  filter.status,
  cursor,
];

/** 进度区只画日志的末尾几行（设计 06b「页面」）；完整的日志在历史里点开一条看。 */
export const LOG_TAIL_LINES = 6;

// ---- 取数（都走生成的客户端，规格 RL-64）----

export const fetchBindings = (): Promise<Outcome<BindingList>> =>
  callApi(() => api.GET("/api/v1/bindings"));

export const fetchRunningReleases = (): Promise<Outcome<ReleasePage>> =>
  callApi(() => api.GET("/api/v1/releases", { params: { query: { status: "running" } } }));

export const fetchRelease = (releaseId: string): Promise<Outcome<ReleaseBody>> =>
  callApi(() => api.GET("/api/v1/releases/{releaseId}", { params: { path: { releaseId } } }));

/** after 是 0 就不带（契约里可省、缺省 0）：第一次从头上读。 */
export const fetchReleaseLog = (
  releaseId: string,
  after: number,
): Promise<Outcome<ReleaseLogPage>> =>
  callApi(() =>
    api.GET("/api/v1/releases/{releaseId}/log", {
      params: { path: { releaseId }, query: after === 0 ? {} : { after } },
    }),
  );

export const fetchPreflight = (
  bindingId: string,
  mode: PreflightMode,
): Promise<Outcome<PreflightBody>> =>
  callApi(() =>
    api.GET("/api/v1/bindings/{bindingId}/releases/preflight", {
      params: { path: { bindingId }, query: { mode } },
    }),
  );

/** 历史的三个过滤：空串是「不限」（契约里三个键都可省，给了空串会被判 400）。 */
export interface ReleaseFilter {
  projectId: string;
  serverId: string;
  status: ReleaseStatus | "";
}

type ReleaseQuery = NonNullable<paths["/api/v1/releases"]["get"]["parameters"]["query"]>;

/** 过滤翻成查询串：不带「不限」的那几个键。 */
export function historyQuery(filter: ReleaseFilter, cursor: string = ""): ReleaseQuery {
  return {
    ...(filter.projectId === "" ? {} : { projectId: filter.projectId }),
    ...(filter.serverId === "" ? {} : { serverId: filter.serverId }),
    ...(filter.status === "" ? {} : { status: filter.status }),
    ...(cursor === "" ? {} : { cursor }),
  };
}

export const fetchReleaseHistory = (
  filter: ReleaseFilter,
  cursor: string,
): Promise<Outcome<ReleasePage>> =>
  callApi(() => api.GET("/api/v1/releases", { params: { query: historyQuery(filter, cursor) } }));

// ---- 纯函数：给人看的样子 ----

/** 提交号给人看的前七位（设计 06b「页面」）；悬停给全的，由页面拿原值去设 title。 */
export function shortReleaseCommit(commit: string): string {
  return commit.slice(0, 7);
}

/** 七步的名字（规格 RL-39 的次序），同后端写进原因和日志里的那几个词。 */
export const STEP_LABELS: Record<StepName, string> = {
  fetch: "取码",
  build: "构建",
  migrate: "迁移",
  switch: "切换",
  restart: "重启",
  health: "健康检查",
  cleanup: "收尾",
};
export const STEP_ORDER: readonly StepName[] = [
  "fetch",
  "build",
  "migrate",
  "switch",
  "restart",
  "health",
  "cleanup",
];

/** 一步的五种结局（规格 RL-39）：色和词。图标由页面按结局取，三重区分。 */
export interface ToneLabel {
  tone: Tone;
  label: string;
}
export const STEP_STATUS_INFO: Record<StepStatus, ToneLabel> = {
  pending: { tone: "neutral", label: "没轮到" },
  running: { tone: "warn", label: "在走" },
  passed: { tone: "ok", label: "通过" },
  failed: { tone: "fail", label: "失败" },
  skipped: { tone: "neutral", label: "跳过" },
};

export const TRIGGER_LABELS: Record<ReleaseTrigger, string> = {
  person: "人发起",
  auto: "自动",
  rollback: "回退",
};

export const RELEASE_STATUS_INFO: Record<ReleaseStatus, { tone: Tone; label: string }> = {
  running: { tone: "warn", label: "在跑" },
  succeeded: { tone: "ok", label: "成功" },
  failed: { tone: "fail", label: "失败" },
  interrupted: { tone: "neutral", label: "被打断" },
};

/**
 * 健康圆点的七种样子（规格 RL-29、RL-30；设计 06b「页面」）：颜色、一个图标、一句词，三重区分，
 * 不靠颜色单独表意（ADR 0004）。shape 是「实心点」「虚线圈」「图标」三种形状；icon 是 shape 为 icon 时画哪一个
 * （这里不认图标库，页面按名字取）。unreachable 和 unknown 照实说，不画成「没在跑」——
 * 旧系统的活性探测出错曾返回假，被画成没在跑（规格 RL-30 的来源）。
 */
export type HealthShape = "dot" | "ring" | "icon";
export type HealthIcon = "square" | "unplug" | "help" | "ban";
export interface HealthInfo {
  tone: Tone;
  shape: HealthShape;
  icon: HealthIcon | null;
  label: string;
}

export function healthInfo(health: Health): HealthInfo {
  switch (health) {
    case "healthy":
      return { tone: "ok", shape: "dot", icon: null, label: "健康" };
    case "unhealthy":
      return { tone: "fail", shape: "dot", icon: null, label: "不健康" };
    case "stopped":
      return { tone: "neutral", shape: "icon", icon: "square", label: "已停止" };
    case "unreachable":
      return { tone: "fail", shape: "icon", icon: "unplug", label: "连不上这台服务器" };
    case "unknown":
      return { tone: "warn", shape: "icon", icon: "help", label: "探测出错" };
    case "not_deployed":
      return { tone: "neutral", shape: "ring", icon: null, label: "未发布" };
    case "disabled":
      return { tone: "neutral", shape: "icon", icon: "ban", label: "已停用" };
  }
}

/**
 * 圆点悬停的说明（规格 RL-30）：不是 healthy 的那几种带上「上次正常：X」（lastHealthyAt，从没健康过就不显示）。
 * 给人看的时间自己拼（lib/time.ts）。
 */
export function healthTitle(health: Health, lastHealthyAt: string): string {
  const { label } = healthInfo(health);
  if (health === "healthy" || lastHealthyAt === "") return label;
  return `${label} · 上次正常：${formatLocalTime(lastHealthyAt)}`;
}

/**
 * 运行的版本和发出去的不一致（规格 RL-31）：现在自报的版本有、发成那一刻记下的也有、两者逐字对不上才算。平台不换算。
 * 2026-11-30 真机实弹后改：基准从发成的提交号换成发成那一刻健康检查读到的自报版本（deployedVersion）。规格允许工程
 * 自报自己的版本号，拿版本号对提交号永远「不一致」——试用自带的演示工程第一次发成后就常亮那一句。发成那一刻没自报的
 * （空串）永远不比。
 */
export function versionMismatch(
  binding: Pick<Binding, "runningVersion" | "deployedVersion">,
): boolean {
  return (
    binding.runningVersion !== "" &&
    binding.deployedVersion !== "" &&
    binding.runningVersion !== binding.deployedVersion
  );
}

/** 预检的七种原因各一句人话（规格 RL-35、RL-67：不能发的几种原因逐条显示）。 */
export const REASON_SENTENCES: Record<PreflightReason, string> = {
  binding_disabled: "这条绑定已停用，恢复后才能发布",
  release_in_flight: "这个工程或这台服务器上有发布还在跑，等它收场再发",
  unconfigured: "平台没有配齐：没有部署钥匙、这台服务器没有连接档案，或者没有填应用根目录",
  declaration_missing: "要发的提交里没有部署声明 nexus.deploy.json",
  declaration_invalid: "要发的提交里部署声明不合形：检查启动命令、监听端口和迁移的三样",
  nothing_to_rollback: "这台服务器上没有上一次发成的提交，没有可回退的版本",
  server_unreachable: "连不上这台服务器",
};
export const reasonSentence = (reason: PreflightReason): string => REASON_SENTENCES[reason];

/** 迁移预告的三种说法（设计 06b「页面」）：null 是算不出；空数组是没有新增；有就列出来（页面另画清单）。 */
export const MIGRATIONS_UNAVAILABLE = "这次没有可预告的迁移：声明里没有迁移目录，或者读不出来";
export const MIGRATIONS_NONE = "这次没有新增迁移脚本";
export function migrationsSentence(pending: Preflight["pendingMigrations"]): string {
  if (pending === null) return MIGRATIONS_UNAVAILABLE;
  if (pending.length === 0) return MIGRATIONS_NONE;
  return `待执行的迁移的预告 ${String(pending.length)} 个`;
}

/**
 * 一条发布收场（或走到一半）的结果给人看：成功是一句绿的话加发成的提交；失败是原因加「已切回上一版」或「没有切回」
 * （规格 RL-45、RL-66）；被打断带平台写的原因（规格 RL-52）。进度区收场后和绑定行「上一次发布的结果」共用。
 */
export interface ReleaseOutcome {
  tone: Tone;
  title: string;
  detail: string;
}
export function releaseOutcome(
  release: Pick<Release, "status" | "step" | "reason" | "switchedBack" | "commit">,
): ReleaseOutcome {
  switch (release.status) {
    case "running":
      return { tone: "warn", title: `正在${STEP_LABELS[release.step]}`, detail: "" };
    case "succeeded":
      return {
        tone: "ok",
        title: "发布成功",
        detail: `线上是提交 ${shortReleaseCommit(release.commit)}`,
      };
    case "failed":
      return {
        tone: "fail",
        title: release.switchedBack ? "发布失败，已切回上一版" : "发布失败，没有切回",
        detail: release.reason,
      };
    case "interrupted":
      return { tone: "neutral", title: "发布被打断", detail: release.reason };
  }
}

/** 绑定行里「上一次发布的结果」那一句（短）；原因放在悬停里。 */
export function lastReleaseLabel(
  release: Pick<Release, "status" | "step" | "switchedBack">,
): string {
  switch (release.status) {
    case "running":
      return `在跑（${STEP_LABELS[release.step]}）`;
    case "succeeded":
      return "成功";
    case "failed":
      return release.switchedBack ? "失败，已切回上一版" : "失败，没有切回";
    case "interrupted":
      return "被打断";
  }
}

/** 页面按服务器把绑定分给各张卡（设计 06b「页面」：绑定清单一次取全，别为绑定行再加一轮请求）。 */
export function groupBindingsByServer(bindings: readonly Binding[]): Map<string, Binding[]> {
  const grouped = new Map<string, Binding[]>();
  for (const binding of bindings) {
    const group = grouped.get(binding.serverId);
    if (group === undefined) grouped.set(binding.serverId, [binding]);
    else group.push(binding);
  }
  return grouped;
}

/** 在途的发布里最早发起的那一条（进度区自动盯上它）；没有是 undefined。 */
export function oldestRunning(releases: readonly Release[]): Release | undefined {
  let oldest: Release | undefined;
  for (const release of releases) {
    if (release.status !== "running") continue;
    if (oldest === undefined || Date.parse(release.startedAt) < Date.parse(oldest.startedAt))
      oldest = release;
  }
  return oldest;
}
