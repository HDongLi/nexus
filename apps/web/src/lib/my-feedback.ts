import type { ApiFailure, paths } from "@nexus/api-client";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";
import {
  EMPTY_FILTER,
  FEEDBACK_POLL_MS,
  FEEDBACK_STATUSES,
  FEEDBACK_TEXT_MAX_CODEPOINTS,
  FEEDBACK_TYPES,
  STATUS_INFO,
  TYPE_LABELS,
  filterActive,
  projectNameOf,
  requiredTextProblem,
  type FeedbackFilter,
  type FeedbackStatus,
  type FeedbackType,
} from "./feedback.ts";
import { accountTitle, findPerson, shortId, type Person } from "./people.ts";
import type { Project } from "./projects.ts";

type MineOk = NonNullable<
  paths["/api/v1/feedback/mine"]["get"]["responses"][200]
>["content"]["application/json"];
type CreateOk = NonNullable<
  paths["/api/v1/feedback"]["post"]["responses"][201]
>["content"]["application/json"];
type LikeOk = NonNullable<
  paths["/api/v1/feedback/{feedbackId}/like"]["put"]["responses"][200]
>["content"]["application/json"];
type ReplyOk = NonNullable<
  paths["/api/v1/feedback/{feedbackId}/replies"]["post"]["responses"][201]
>["content"]["application/json"];

/**
 * 用户侧意见页 `/my-feedback` 的纯函数与契约类型（2026-12-06，规格 FB-01..FB-16）。
 * 形状全部来自生成的契约（铁律 2），时间线类型天生不含 internal（规格 FB-15）；
 * 下面的 publicTimelinePosts 再做一道运行时兜底，保证内部备注绝不出现在用户页面上。
 */

/** 我的意见清单回体。 */
export type MyFeedbackList = NonNullable<MineOk>;

/** 用户侧看到的一条意见：十三个键，posts 只有公开的三种。 */
export type MyFeedbackItem = NonNullable<MineOk>["items"][number];

/** 用户侧时间线的一条：只有 user、answer、notice 三种。 */
export type PublicFeedbackPost = MyFeedbackItem["posts"][number];

export type PublicPostKind = PublicFeedbackPost["kind"];
export type CreateFeedbackResult = NonNullable<CreateOk>;
export type LikeFeedbackResult = NonNullable<LikeOk>;
export type ReplyFeedbackResult = NonNullable<ReplyOk>;

export {
  EMPTY_FILTER,
  FEEDBACK_POLL_MS,
  FEEDBACK_STATUSES,
  FEEDBACK_TEXT_MAX_CODEPOINTS,
  FEEDBACK_TYPES,
  STATUS_INFO,
  TYPE_LABELS,
  filterActive,
  projectNameOf,
  requiredTextProblem,
  type FeedbackFilter,
  type FeedbackStatus,
  type FeedbackType,
};

/** 公开时间线三种记录给人看的词（规格「术语」；不含内部备注）。 */
export const PUBLIC_KIND_LABELS: Record<PublicPostKind, string> = {
  user: "留言",
  answer: "答复",
  notice: "通知",
};

const PUBLIC_KINDS = new Set<string>(["user", "answer", "notice"]);

/** Unicode 码点计数（去掉首尾空白），同服务器校验口径（规格 FB-09、FB-13）。 */
export function codepointLength(text: string): number {
  return [...text.trim()].length;
}

/** 提交时工程必选（规格 FB-09）。 */
export function submitProjectProblem(projectId: string): string | null {
  return projectId.trim() === "" ? "先选一个工程。" : null;
}

/**
 * 在浏览器端筛选「我的意见」（GET /api/v1/feedback/mine 不带查询参数，回调用者全部意见，新的在前）。
 * 保持服务端返回的次序不变。
 */
export function filterMyFeedback(
  items: readonly MyFeedbackItem[],
  filter: FeedbackFilter,
): MyFeedbackItem[] {
  return items.filter((item) => {
    if (filter.projectId !== "" && item.projectId !== filter.projectId) return false;
    if (filter.status !== "" && item.status !== filter.status) return false;
    if (filter.type !== "" && item.type !== filter.type) return false;
    return true;
  });
}

/**
 * 公开时间线：旧的在前（规格「几样形状」），同一时刻保持接口给的次序（稳定排序）。
 * 额外过滤非公开类型（防御性兜底，规格 FB-15：用户侧绝不展示 internal）。
 */
export function publicTimelinePosts(posts: readonly PublicFeedbackPost[]): PublicFeedbackPost[] {
  return posts
    .filter((post) => PUBLIC_KINDS.has(post.kind))
    .map((post, index) => ({ post, index }))
    .sort((a, b) => (a.post.at === b.post.at ? a.index - b.index : a.post.at < b.post.at ? -1 : 1))
    .map((entry) => entry.post);
}

/**
 * 用户侧时间线一条记录是谁写的：
 * - createdById 为 null：平台（通知）
 * - 自己的留言或作者是当前登录人：我
 * - 同事名录里找得到：显示名（空则用户名）
 * - 名录已取到但不在里面：编号前八位加「已停用」（名录只列启用账号，规格 G-07）
 * - 名录还没取到或拉取失败：处理人
 */
export function publicPostAuthor(
  post: PublicFeedbackPost,
  currentUserId: string | undefined,
  people: readonly Person[] | undefined,
): string {
  if (post.createdById === null) {
    return post.kind === "answer" ? "研发工作台" : "平台";
  }
  if (post.kind === "user" || (currentUserId !== undefined && post.createdById === currentUserId)) {
    return "我";
  }
  if (people === undefined) return "处理人";
  const found = findPerson(post.createdById, people);
  return found === undefined ? `${shortId(post.createdById)}（已停用）` : accountTitle(found);
}

/** 研发工作台经跨面协同桥回写至生产节点的公开答复帖（created_by_id 原生置空，与系统通知区分）。 */
export function isCrossFaceReplyPost(post: PublicFeedbackPost): boolean {
  return post.createdById === null && post.kind === "answer";
}

/** 该条意见是否已包含来自研发工作台跨面回写的公开答复记录。 */
export function hasCrossFaceWriteback(item: MyFeedbackItem): boolean {
  return item.posts.some((post) => isCrossFaceReplyPost(post));
}

/** 追加留言时是否会自动重开并回到待分拣（规格 FB-14：追问中、完结、已驳回三种会重开）。 */
export function reopensOnReply(status: FeedbackStatus): boolean {
  return status === "questioned" || status === "done" || status === "rejected";
}

/** 已进队列的意见不能追加留言（规格 FB-14：后端回 409 feedback_item_queued）。 */
export function canReply(status: FeedbackStatus): boolean {
  return status !== "queued";
}

/** 追加留言输入框下方的提示文案，明确告知会否重开与限频规则。 */
export function replyHintFor(status: FeedbackStatus): string {
  if (reopensOnReply(status)) {
    return "发送后会自动重开并回到「待分拣」（最多 2000 字；与提交共用 60 秒限频）。";
  }
  return "补充更多细节给处理人（最多 2000 字；与提交共用 60 秒限频）。";
}

/** 追加留言按钮的字样：会触发重开的状态明确写出「并重开」。 */
export function replyButtonLabel(status: FeedbackStatus): string {
  return reopensOnReply(status) ? "发送留言并重开" : "发送留言";
}

/** 展开行里的状态处境说明（待分拣无需额外解释）。 */
export function statusContextNote(status: FeedbackStatus): string | null {
  switch (status) {
    case "questioned":
      return "处理人正在追问，请补充说明；追加留言后意见会自动重开并回到「待分拣」。";
    case "queued":
      return "这条意见已进入队列处理中，暂不能追加留言；有新情况请另提一条。";
    case "done":
      return "这条意见已完结；如果还有新情况，追加留言会自动重开并回到「待分拣」。";
    case "rejected":
      return "这条意见已被驳回；如果有新的补充，追加留言会自动重开并回到「待分拣」。";
    case "pending":
      return null;
  }
}

/** 工程清单已取到且这条意见的工程不在可见清单里（已删除或失去可见权限）。 */
export function projectGoneForUser(
  item: MyFeedbackItem,
  projects: readonly Project[] | undefined,
): boolean {
  return projects !== undefined && !projects.some((project) => project.id === item.projectId);
}

/** 把刚提交的意见插到最前（最新在前，规格 FB-11）；若已存在则原位替换。 */
export function prependMyItem(
  items: readonly MyFeedbackItem[],
  created: MyFeedbackItem,
): MyFeedbackItem[] {
  if (items.some((row) => row.id === created.id)) {
    return items.map((row) => (row.id === created.id ? created : row));
  }
  return [created, ...items];
}

/** 原位替换一条意见，保持列表顺序不动。 */
export function replaceMyItem(
  items: readonly MyFeedbackItem[],
  updated: MyFeedbackItem,
): MyFeedbackItem[] {
  return items.some((row) => row.id === updated.id)
    ? items.map((row) => (row.id === updated.id ? updated : row))
    : [...items];
}

/** 把点赞接口返回的新赞数与状态写回对应行。 */
export function applyLikeToItems(
  items: readonly MyFeedbackItem[],
  id: string,
  result: LikeFeedbackResult,
): MyFeedbackItem[] {
  return items.map((row) =>
    row.id === id ? { ...row, likeCount: result.likeCount, liked: result.liked } : row,
  );
}

/** 提交意见失败翻译：404 细化为工程不可见或已删除（规格 FB-05、FB-09）。 */
export function explainSubmitFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  if (failure.code === "not_found") {
    return {
      title: "找不到这个工程",
      detail: "这个工程可能已删除，或你没有访问权限。刷新工程清单后再试。",
    };
  }
  return explainFailure(failure, details);
}

/** 点赞失败翻译：404 细化为意见或所属工程不可见（规格 FB-12）。 */
export function explainLikeFailure(failure: ApiFailure, details: FailureDetails = {}): Explanation {
  if (failure.code === "not_found") {
    return {
      title: "暂时不能点赞",
      detail: "这条意见不存在，或它所属的工程已删除、不可见。",
    };
  }
  return explainFailure(failure, details);
}

/** 追加留言失败翻译：409（已进队列）、429（限频）、400、500 由统一翻译表给出人话。 */
export function explainReplyFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  return explainFailure(failure, details);
}
