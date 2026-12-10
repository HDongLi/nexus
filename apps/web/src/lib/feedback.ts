import type { paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import type { InspectionHit } from "./failure.ts";
import { accountTitle, shortId, type Account } from "./people.ts";
import { displayNameOf, type Project } from "./projects.ts";
import { inspectionHitsLine } from "./queue.ts";

type ListOk = NonNullable<
  paths["/api/v1/feedback"]["get"]["responses"][200]
>["content"]["application/json"];
type CountsOk = NonNullable<
  paths["/api/v1/feedback/counts"]["get"]["responses"][200]
>["content"]["application/json"];
type AcceptOk = NonNullable<
  paths["/api/v1/feedback/{feedbackId}/accept"]["post"]["responses"][200]
>["content"]["application/json"];

/**
 * 意见分拣页的纯函数（设计 11「页面」，2026-12-03 T-0094）：形状全部来自生成的契约（规格 FB-39），
 * 这里不手写接口路径和类型。取数与四个动作在 use-feedback.ts——两份合起来过 400 行线（铁律 8），
 * 同服务器页把取数拆进 use-servers-page.ts 的做法。
 * 单元测试在 feedback.test.ts（标签表、筛选串、时间线排序、码点数、徽章文案，规格 FB-39 到 FB-42 的落点）。
 */

/** 一条意见：恰好十三个键（规格「几样形状」）。 */
export type Feedback = NonNullable<ListOk>["items"][number];

/** 时间线的一条：五个键；平台写的通知 createdById 是 null。 */
export type FeedbackPost = Feedback["posts"][number];

/** 意见池接口的成功回体：清单加全池的计数。 */
export type FeedbackList = NonNullable<ListOk>;

/** 计数接口的成功回体：待分拣几条、追问中几条。 */
export type FeedbackCounts = NonNullable<CountsOk>;

/** 接受进队列的成功回体：写完看一眼之后的意见、任务编号、脱敏时带命中。 */
export type AcceptResult = NonNullable<AcceptOk>;

export type FeedbackStatus = Feedback["status"];
export type FeedbackType = Feedback["type"];
export type PostKind = FeedbackPost["kind"];

/** 分拣的四个动作（规格 FB-18 到 FB-21）。 */
export type TriageAction = "accept" | "reject" | "question" | "note";

/** 轮询间隔 60 秒：徽章和清单都在这个节拍上跟上（规格 FB-42 的初值，没有实测依据）。 */
export const FEEDBACK_POLL_MS = 60_000;

/** 正文、理由、问题、备注都限 2000 个码点（规格 FB-09、FB-19 到 FB-21）。页面先挡一遍，服务器仍把关。 */
export const FEEDBACK_TEXT_MAX_CODEPOINTS = 2000;

export const FEEDBACK_STATUSES: readonly FeedbackStatus[] = [
  "pending",
  "questioned",
  "queued",
  "done",
  "rejected",
];
export const FEEDBACK_TYPES: readonly FeedbackType[] = ["bug", "idea", "question"];

/**
 * 五个状态给人看的一对：色和词（规格 FB-16）。琥珀是「要人来分拣」；灰是在等别人（提交人回话、队列干活）
 * 或已经关掉；绿是完结；红是驳回——从提交人那头看是「没有采纳」，和灰色的两种在途分开。
 */
export const STATUS_INFO: Record<FeedbackStatus, { tone: StatusTone; label: string }> = {
  pending: { tone: "warn", label: "待分拣" },
  questioned: { tone: "neutral", label: "追问中" },
  queued: { tone: "neutral", label: "已进队列" },
  done: { tone: "ok", label: "完结" },
  rejected: { tone: "fail", label: "已驳回" },
};

/** 三个类型给人看的词（规格「术语」）。 */
export const TYPE_LABELS: Record<FeedbackType, string> = {
  bug: "问题",
  idea: "想法",
  question: "咨询",
};

/** 时间线四种记录给人看的词（规格「术语」）。 */
export const KIND_LABELS: Record<PostKind, string> = {
  user: "留言",
  answer: "答复",
  notice: "通知",
  internal: "内部备注",
};

/** 四个筛选，空串或省略是「全部」（规格 FB-31；2026-12-10 T-0118 增加跨面来源节点 sourceNode）。 */
export interface FeedbackFilter {
  projectId: string;
  status: string;
  type: string;
  sourceNode?: string | undefined;
}

export const EMPTY_FILTER: FeedbackFilter = { projectId: "", status: "", type: "" };

function isStatus(value: string): value is FeedbackStatus {
  return (FEEDBACK_STATUSES as readonly string[]).includes(value);
}

function isType(value: string): value is FeedbackType {
  return (FEEDBACK_TYPES as readonly string[]).includes(value);
}

/**
 * 筛选到接口的查询串：各项都可省，选了「全部」的那个键不出现（契约是严格对象，带空串回 400）。
 * 不是词表里的值（地址栏里手滑的）也当没选，不去问接口要一个「请求不合法」。
 */
export function feedbackQuery(filter: FeedbackFilter): {
  projectId?: string;
  sourceNode?: string;
  status?: FeedbackStatus;
  type?: FeedbackType;
} {
  const query: {
    projectId?: string;
    sourceNode?: string;
    status?: FeedbackStatus;
    type?: FeedbackType;
  } = {};
  if (filter.projectId !== "") query.projectId = filter.projectId;
  if (filter.sourceNode !== undefined && filter.sourceNode !== "") {
    query.sourceNode = filter.sourceNode;
  }
  if (isStatus(filter.status)) query.status = filter.status;
  if (isType(filter.type)) query.type = filter.type;
  return query;
}

export function filterActive(filter: FeedbackFilter): boolean {
  return (
    filter.projectId !== "" ||
    filter.status !== "" ||
    filter.type !== "" ||
    (filter.sourceNode !== undefined && filter.sourceNode !== "")
  );
}

/** 清单那条查询的键：筛选一变就换一条（设计 11「页面」；未选 sourceNode 时保持原有五元键兼容单测）。 */
export function feedbackListKey(filter: FeedbackFilter): string[] {
  const base = ["feedback", "list", filter.projectId, filter.status, filter.type];
  return filter.sourceNode !== undefined && filter.sourceNode !== ""
    ? [...base, filter.sourceNode]
    : base;
}

/**
 * 时间线按时刻排，旧的在前（规格「几样形状」）。接口已经按库发的序号排好，这里是第二道：
 * 同一时刻的几条保持接口给的次序（稳定排序），不按文字或编号重排。
 */
export function timelinePosts(posts: readonly FeedbackPost[]): FeedbackPost[] {
  return posts
    .map((post, index) => ({ post, index }))
    .sort((a, b) => (a.post.at === b.post.at ? a.index - b.index : a.post.at < b.post.at ? -1 : 1))
    .map((entry) => entry.post);
}

/**
 * 必填的文字（理由、问题、备注）：去掉首尾空白后 1 到 2000 个码点（规格 FB-19 到 FB-21）。
 * 能提交回 null；不能提交回一句挨着输入框说的话。四字节字符算一个，同服务器的数法。
 */
export function requiredTextProblem(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === "") return "先写一句。";
  if ([...trimmed].length > FEEDBACK_TEXT_MAX_CODEPOINTS)
    return `太长：最多 ${String(FEEDBACK_TEXT_MAX_CODEPOINTS)} 个字。`;
  return null;
}

/**
 * 接受时的任务说明：留空就用意见的原文（规格 FB-18），所以空不算问题；写了就同上限制。
 */
export function acceptTextProblem(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if ([...trimmed].length > FEEDBACK_TEXT_MAX_CODEPOINTS)
    return `太长：最多 ${String(FEEDBACK_TEXT_MAX_CODEPOINTS)} 个字。`;
  return null;
}

/** 接受的请求体：说明去掉首尾空白，空着就不带（契约里整个体都可省）。 */
export function acceptBody(text: string): { text?: string } {
  const trimmed = text.trim();
  return trimmed === "" ? {} : { text: trimmed };
}

/** 确认态常显的那两句（规格 FB-41）。 */
export function acceptSentence(projectName: string): string {
  return `会在工程 ${projectName} 的队列里入一条任务`;
}
export const REJECT_SENTENCE = "提交人会看到理由，不能收回";

/** 行下常显的几句处境（设计 11「页面」）。 */
export const QUESTIONED_NOTE = "在等提交人回话；回了话会回到待分拣";
export const PROJECT_GONE_NOTE = "工程已删除，接受不了：可以驳回，或先放着";
export const WITHDRAW_NOTE = "要撤回，去队列页取消那个任务；取消后这条意见会回到待分拣";

/** 422 旁边列出命中的类型和次数；服务器没给就如实说。 */
export function blockedHitsLine(hits: readonly InspectionHit[]): string {
  return hits.length > 0 ? inspectionHitsLine(hits) : "服务器没有说明命中了什么";
}

/**
 * 侧栏徽章画什么（设计 11 裁决 1）：两个数都是零不画；待分拣大于零画琥珀色的「待分拣 N」；
 * 只有追问中不为零时画中性的「追问中 M」。侧栏宽 240 像素，两个标签并排放不下，所以只显示要紧的那一个，
 * 悬停的说明里给全。
 */
export function badgeInfo(counts: FeedbackCounts): {
  tone: "warn" | "neutral";
  label: string;
  title: string;
} | null {
  const title = `待分拣 ${String(counts.pending)} · 追问中 ${String(counts.questioned)}`;
  if (counts.pending > 0) return { tone: "warn", label: `待分拣 ${String(counts.pending)}`, title };
  if (counts.questioned > 0)
    return { tone: "neutral", label: `追问中 ${String(counts.questioned)}`, title };
  return null;
}

/** 顶部那两个数（规格 FB-32）：各自一个带词的标记，零也照实显示。 */
export function countBadges(counts: FeedbackCounts): { tone: "warn" | "neutral"; label: string }[] {
  return [
    { tone: "warn", label: `待分拣 ${String(counts.pending)}` },
    { tone: "neutral", label: `追问中 ${String(counts.questioned)}` },
  ];
}

/**
 * 按账号编号起名（规格 FB-39：名字由页面另问身份模块）。账号清单还没到才真叫取不到，不下结论；
 * 取到了而编号不在里面：账号删了，显示编号前八位加「已删除」。显示名空着就回落成用户名。
 */
export function accountName(id: string, accounts: readonly Account[] | undefined): string {
  if (accounts === undefined) return "（提交人名取不到）";
  const account = accounts.find((item) => item.id === id);
  return account === undefined ? `${shortId(id)}（账号已删除）` : accountTitle(account);
}

/** 时间线一条是谁写的：平台写的通知没有作者（规格「几样形状」）。 */
export function postAuthor(post: FeedbackPost, accounts: readonly Account[] | undefined): string {
  return post.createdById === null ? "平台" : accountName(post.createdById, accounts);
}

/** 工程名（规格 FB-39）：显示名空着回落成短名；清单里没有的工程是「（工程已删除）」。 */
export function projectNameOf(id: string, projects: readonly Project[] | undefined): string {
  if (projects === undefined) return "（工程名取不到）";
  const project = projects.find((item) => item.id === id);
  return project === undefined ? "（工程已删除）" : displayNameOf(project);
}

/** 待分拣而工程已删除的：接受点不动（规格题 7：只能驳回或放着）。清单没到时不下结论。 */
export function projectGone(item: Feedback, projects: readonly Project[] | undefined): boolean {
  return projects !== undefined && !projects.some((project) => project.id === item.projectId);
}

/**
 * 把动作带回的那条意见写回清单（规格 FB-42：做完立刻用响应里那条重画）。已有的原位换掉，次序不动；
 * 不在这一页清单里（筛选把它滤掉了）就什么都不做——真实的次序和去留由紧跟着的一次重取来定。
 */
export function replaceItem(items: readonly Feedback[], item: Feedback): Feedback[] {
  return items.some((row) => row.id === item.id)
    ? items.map((row) => (row.id === item.id ? item : row))
    : [...items];
}

/**
 * 确认态那句在页面账上的键：「编号:动作」。接受、驳回两颗两步确认钮各管各的那一句，先点的到点不收后点的
 * （2026-12-03 审查 D-01：从前按编号共一个槽）。前缀是编号加冒号，动作区卸载时按这个前缀把这一条的几句一并收掉。
 */
export function armedKey(id: string, action: TriageAction): string {
  return `${id}:${action}`;
}

/** 会进确认态的两个动作，页面上按这个次序列那几句：接受在前、驳回在后。 */
export const ARMING_ACTIONS: readonly TriageAction[] = ["accept", "reject"];

/** 这一条此刻常显的几句后果：哪一颗在确认态就有哪一句，按 ARMING_ACTIONS 的次序；别条意见的不算。 */
export function armedSentencesOf(
  armed: Readonly<Record<string, string>>,
  id: string,
): readonly string[] {
  const out: string[] = [];
  for (const action of ARMING_ACTIONS) {
    const sentence = armed[armedKey(id, action)];
    if (sentence !== undefined) out.push(sentence);
  }
  return out;
}
