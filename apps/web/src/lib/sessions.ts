import type { paths } from "@nexus/api-client";
import { isProjectId } from "./projects.ts";

type SessionsOk = NonNullable<
  paths["/api/v1/projects/{projectId}/sessions"]["get"]["responses"][200]
>["content"]["application/json"];
type TranscriptOk = NonNullable<
  paths["/api/v1/projects/{projectId}/sessions/{sessionId}/transcript"]["get"]["responses"][200]
>["content"]["application/json"];
type MessageOk = NonNullable<
  paths["/api/v1/projects/{projectId}/sessions/{sessionId}/messages"]["post"]["responses"][201]
>["content"]["application/json"];
type SandboxesOk = NonNullable<
  paths["/api/v1/projects/{projectId}/sandboxes"]["get"]["responses"][200]
>["content"]["application/json"];
type AssistantsOk = NonNullable<
  paths["/api/v1/assistants"]["get"]["responses"][200]
>["content"]["application/json"];
type OverviewOk = NonNullable<
  paths["/api/v1/overview"]["get"]["responses"][200]
>["content"]["application/json"];

/** 一个会话：恰好十四个键（规格 A-01 的表；第十四个是 archivedAt，2026-12-01 加，空串是没收起）。形状来自生成的契约。 */
export type Session = NonNullable<SessionsOk>["sessions"][number];

/** 会话清单接口的成功回体。 */
export type SessionList = NonNullable<SessionsOk>;

/** 轨迹的一条：恰好九个键。 */
export type Entry = NonNullable<TranscriptOk>["entries"][number];

/** 轨迹的一页：entries、会话的 lastSeq、更早的还有没有。 */
export type TranscriptPage = NonNullable<TranscriptOk>;

/** 一个附件：恰好四个键，没有路径（A-39）。 */
export type Attachment = NonNullable<
  paths["/api/v1/projects/{projectId}/attachments"]["post"]["responses"][201]
>["content"]["application/json"]["attachment"];

/** 发消息 201 带回的一整套：条目、会话、安检结论。 */
export type MessageSent = NonNullable<MessageOk>;

/** 安检结论的两个键（规格 A-01 的表）；拦截不回 201，页面上只有 passed 和 redacted。 */
export type Inspection = NonNullable<MessageOk>["inspection"];

/** 一个沙盒：恰好十五个键，state 是现场算出来的九态之一。 */
export type Sandbox = NonNullable<SandboxesOk>["sandboxes"][number];

/** 沙盒清单接口的成功回体：清单加配额。 */
export type SandboxList = NonNullable<SandboxesOk>;

/** 助手清单里的一条：编号、名字、此刻能不能用。 */
export type Assistant = NonNullable<AssistantsOk>["assistants"][number];

/** 工作台总览里一个工程的一条（A-08）：主会话加三个数。 */
export type ProjectState = NonNullable<OverviewOk>["projects"][number];

/**
 * 会话标题：主会话有专名「主会话」（它的 name 是空串），聊天位和沙盒会话用名字。
 * 聊天位的名字允许是空串（后端不挡），空了给「聊天位」不重号——清单里总得有个可点的词。
 */
export function sessionTitle(session: Pick<Session, "kind" | "name">): string {
  if (session.kind === "main") return "主会话";
  if (session.name !== "") return session.name;
  return session.kind === "sandbox" ? "沙盒会话" : "聊天位";
}

/** 会话清单的排序（设计 04「页面」）：主会话置顶，聊天位跟着，沙盒会话殿后；同组按创建先后。 */
export function sortSessions(sessions: readonly Session[]): Session[] {
  const rank = (kind: Session["kind"]): number => (kind === "main" ? 0 : kind === "chat" ? 1 : 2);
  return [...sessions].sort(
    (a, b) =>
      rank(a.kind) - rank(b.kind) ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id),
  );
}

/**
 * 清单变了之后该选中谁：选中的那段还在就还是它；不在了（收起了、沙盒废弃时连带收起了）回到主会话，
 * 没有主会话就第一段；清单空了给 null（不动）。
 * 2026-12-01（T-0066，A-79）从会话页的副作用里抽出来：收起会话之后选中落到谁，单元测试要表驱动。
 */
export function nextSelection(
  sessions: readonly Session[],
  selectedId: string | null,
): string | null {
  if (selectedId !== null && sessions.some((session) => session.id === selectedId))
    return selectedId;
  const main = sessions.find((session) => session.kind === "main") ?? sessions[0];
  return main === undefined ? null : main.id;
}

/**
 * 头部给不给「删除」（A-79，2026-12-01 T-0066）：只有聊天位。主会话一个工程恰有一个、不收起（A-75）；
 * 沙盒会话跟着沙盒走，废弃沙盒时才连带收起（A-77）——页面上对它废弃沙盒就是了。
 * 页面上这个动作叫「删除」，接口是「收起」：只从清单里去掉，记录和对话轨迹平台还留着。
 */
export function canArchiveSession(session: Pick<Session, "kind">): boolean {
  return session.kind === "chat";
}

/** 清单去掉一段（收起了、沙盒废弃时连带收起了）：页面不等重取，先把它从缓存里拿掉。 */
export function withoutSession(list: SessionList, sessionId: string): SessionList {
  return { ...list, sessions: list.sessions.filter((session) => session.id !== sessionId) };
}

/** 会话状态给人看的一对：色点和词。圆点不是唯一的提示，词要说清楚（ui-kit StatusBadge 的约定）。 */
export function sessionStatusInfo(session: Pick<Session, "status" | "working">): {
  tone: "ok" | "warn" | "neutral";
  label: string;
} {
  if (session.status === "running") {
    // working 只在 running 时有意义（规格 A-01 的表）。
    return session.working ? { tone: "warn", label: "在干活" } : { tone: "ok", label: "空闲" };
  }
  if (session.status === "starting") return { tone: "warn", label: "拉起中" };
  return { tone: "neutral", label: "没起" };
}

/** 工作台总览的一个点（设计 04「页面」）：灰没起、绿空闲、黄在干活，看的是主会话。 */
export function overviewDot(state: Pick<ProjectState, "session">): {
  tone: "ok" | "warn" | "neutral";
  label: string;
} {
  if (state.session === null) return { tone: "neutral", label: "没起" };
  return sessionStatusInfo(state.session);
}

/**
 * 总览一行的计数文案（A-08 的三个数，只读库的口径）。冲突数是库里的近似口径（设计 04 裁决 5）：
 * 页面按裁决写「有冲突记录」，不说「冲突中」——逐沙盒的精确状态在会话页的沙盒面板里。
 */
export function overviewCounts(state: ProjectState): string {
  return `在役沙盒 ${state.activeSandboxes} · 在跑聊天位 ${state.runningChats}`;
}

/** 安检命中的总次数：「已自动脱敏 N 项」的 N。形状同契约里的 hits（类型加次数）。 */
export function redactedCount(hits: readonly { type: string; count: number }[]): number {
  return hits.reduce((total, hit) => total + hit.count, 0);
}

/**
 * 两条轨迹合成一条：按序号去重（流先订阅再补历史、发送的 201 与流的推送赛跑，同一条会到两次），
 * 按序号升序排。同一序号后来的一方不覆盖先到的：两边都是平台写的同一条，先到的已经画上了。
 */
export function mergeEntries(existing: readonly Entry[], incoming: readonly Entry[]): Entry[] {
  const bySeq = new Map<number, Entry>();
  for (const entry of existing) bySeq.set(entry.seq, entry);
  for (const entry of incoming) if (!bySeq.has(entry.seq)) bySeq.set(entry.seq, entry);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * 附件大小给人看的写法：不满 1 KB 按字节说，往后按 KB、MB、GB，一位小数封顶。
 * GB 一档是 2026-12-04（T-0090 审查 D-05）补的：数据工单页的导出成品、分片上传的文件上得了 GiB，原先一过 1 GiB 就显示成「1024.0 MB」。
 * 这一档照 MB 一档的规矩（1024 进位、固定一位小数），上面两档的行为没动；全站的字节数都走这一个函数（数据页原先自己的一支已并入）。
 */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** 沙盒九态给人看的一对：色和词（A-48 的次序是后端的事，这里只管说人话）。 */
export function sandboxStateInfo(state: Sandbox["state"]): {
  tone: "ok" | "fail" | "warn" | "neutral";
  label: string;
} {
  switch (state) {
    case "ready":
      return { tone: "ok", label: "可合入" };
    case "resolved":
      return { tone: "ok", label: "冲突已解" };
    case "conflict":
      return { tone: "fail", label: "冲突" };
    case "missing":
      return { tone: "fail", label: "目录不在" };
    case "dirty":
      return { tone: "warn", label: "有未提交改动" };
    case "merged":
      return { tone: "neutral", label: "已合入" };
    case "discarded":
      return { tone: "neutral", label: "已废弃" };
    case "unknown":
      return { tone: "neutral", label: "状态不明" };
    default:
      return { tone: "neutral", label: "空闲" };
  }
}

/**
 * 在役的沙盒：还没合入的（配额数的是它们，A-45）。清单接口本就只回没废弃的（routes-sandbox 的说明），
 * 已合入的也还在清单里（名字占着，合入即收场但记录在），它们不占配额。
 */
export function activeSandboxes(sandboxes: readonly Sandbox[]): Sandbox[] {
  return sandboxes.filter((box) => box.state !== "merged");
}

/** 配额给人看的一句：在役几个、上限几个。 */
export function quotaLine(quota: number, activeCount: number): string {
  return `在役 ${activeCount} · 配额 ${quota}`;
}

/** 与默认分支的差给人看的一句。算不出来（null）就如实说算不出。 */
export function aheadBehindLine(box: Pick<Sandbox, "ahead" | "behind">): string {
  const ahead = box.ahead === null ? "?" : String(box.ahead);
  const behind = box.behind === null ? "?" : String(box.behind);
  return `领先 ${ahead} · 落后 ${behind}`;
}

/** 消息正文的上限：1 到 20000 个码点（A-29 的初值；页面先挡一遍，服务器仍按同一上限把关）。 */
export const MESSAGE_MAX_CODEPOINTS = 20_000;

export function messageTooLong(text: string): boolean {
  return [...text].length > MESSAGE_MAX_CODEPOINTS;
}

/** 会话页地址栏里可省的参数（设计 05「入口」，2026-11-29 第 5 片只增）：session 点名进页面先选哪一段。 */
export interface SessionSearch {
  session?: string;
}

/** 只认字符串；别的形状当没给（地址栏谁都能改）。 */
export function sessionSearch(search: Record<string, unknown>): SessionSearch {
  return typeof search.session === "string" ? { session: search.session } : {};
}

/**
 * 地址栏点名的那一段。不是编号的形状就当没点名：选中的那段不在清单里时页面本来就回到主会话，
 * 这里先挡一道，不必去清单里找一个不可能在的编号。
 */
export function preselectFrom(search: SessionSearch): string | null {
  return search.session !== undefined && isProjectId(search.session) ? search.session : null;
}
