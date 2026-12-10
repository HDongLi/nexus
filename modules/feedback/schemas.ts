import { codepoints } from "@nexus/sessions";
import { z } from "zod";

/**
 * 意见模块的契约形状与规则（设计 11「契约」）。这个文件只依赖 zod 和会话模块出口的码点数法：
 * 路由声明、契约测试、用例校验三方共用同一套式子和上限，不抄第二遍（同队列、会话模块的做法）。
 *
 * 两层（裁决 8）：JSON 合不合法、键多不多、类型枚举、是不是布尔，由路由的形状挡成 400；
 * 长度（去掉首尾空白后 1 到 2000 个码点）、空字符和「看不看得见」「是不是本人」在用例里查。
 */

/** 正文、留言、答复、内部备注都限 2000 个码点（规格的初值，沿用旧值）。 */
export const TEXT_MAX_CODEPOINTS = 2_000;
/** 限频的窗口：同一账号 60 秒内的第二条提交或留言回 429（规格 FB-09 的初值，没有实测依据）。 */
export const RATE_WINDOW_MS = 60_000;

export const feedbackTypeSchema = z.enum(["bug", "idea", "question"]);
export type FeedbackType = z.output<typeof feedbackTypeSchema>;

export const feedbackStatusSchema = z.enum(["pending", "questioned", "queued", "done", "rejected"]);
export type FeedbackStatus = z.output<typeof feedbackStatusSchema>;

/** 时间线四种；用户侧的响应里没有 internal（规格 FB-15）。 */
export const postKindSchema = z.enum(["user", "answer", "notice", "internal"]);
export type PostKind = z.output<typeof postKindSchema>;
export const publicPostKindSchema = z.enum(["user", "answer", "notice"]);

const uuid = z.string().uuid();
const datetime = z.iso.datetime();
const count = z.number().int().min(0);

/** 时间线的一条，五个键，严格对象。平台写的通知 createdById 是 null。 */
export const postSchema = z.strictObject({
  id: uuid,
  kind: postKindSchema,
  createdById: uuid.nullable(),
  text: z.string(),
  at: datetime,
});

/** 用户侧的那一套：kind 只有前三个取值。 */
export const publicPostSchema = z.strictObject({
  id: uuid,
  kind: publicPostKindSchema,
  createdById: uuid.nullable(),
  text: z.string(),
  at: datetime,
});

const itemFields = {
  id: uuid,
  projectId: uuid,
  createdById: uuid,
  type: feedbackTypeSchema,
  text: z.string(),
  status: feedbackStatusSchema,
  /** 此刻指着的队列任务，没有就是空串。 */
  taskId: z.string(),
  /** 完结那次合入的提交，没有就是空串。 */
  mergeCommit: z.string(),
  likeCount: count,
  liked: z.boolean(),
  /** 跨面来源生产节点短名（本机直提为 null；可选以兼容存量 13 键客户端夹具，2026-12-10 T-0117）。 */
  sourceNode: z.string().nullable().optional(),
  /** 源生产节点意见单编号（本机直提为 null；可选以兼容存量 13 键客户端夹具，2026-12-10 T-0117）。 */
  remoteFeedbackId: uuid.nullable().optional(),
  createdAt: datetime,
  updatedAt: datetime,
};

/** Feedback 恰好十三个键（规格「几样形状」），严格对象；分拣侧的，时间线全有。 */
export const feedbackSchema = z.strictObject({ ...itemFields, posts: z.array(postSchema) });
/** 用户侧的：只差 posts 一项——里面没有 internal。 */
export const publicFeedbackSchema = z.strictObject({
  ...itemFields,
  posts: z.array(publicPostSchema),
});

/** 五个请求体都是严格对象（规格 FB-02：多一个键一律 400）。长度在用例里查，这里只认字符串。 */
export const createFeedbackRequest = z.strictObject({
  projectId: uuid,
  type: feedbackTypeSchema,
  text: z.string(),
});
export const setLikeRequest = z.strictObject({ liked: z.boolean() });
export const replyRequest = z.strictObject({ text: z.string() });
/** 接受的体可以整个不带；带了只认 text。 */
export const acceptFeedbackRequest = z.strictObject({ text: z.string().optional() });
export const rejectFeedbackRequest = z.strictObject({ text: z.string() });
export const questionFeedbackRequest = z.strictObject({ text: z.string() });
export const addFeedbackNoteRequest = z.strictObject({ text: z.string() });

/** 路径里的 feedbackId 是编号，不是名字（规格 FB-01）。 */
export const feedbackIdParam = z.strictObject({ feedbackId: uuid });

/** 清单的查询串：四个都可省，给了就要对形状；别的键 400。 */
export const listFeedbackQuery = z.strictObject({
  projectId: uuid.optional(),
  sourceNode: z.string().min(1).max(32).optional(),
  status: feedbackStatusSchema.optional(),
  type: feedbackTypeSchema.optional(),
});

export const feedbackCountsSchema = z.strictObject({ pending: count, questioned: count });
export const likeResultSchema = z.strictObject({ likeCount: count, liked: z.boolean() });
export const singleItemSchema = z.strictObject({ item: feedbackSchema });
export const publicItemSchema = z.strictObject({ item: publicFeedbackSchema });
export const myFeedbackSchema = z.strictObject({ items: z.array(publicFeedbackSchema) });
export const listFeedbackResponseSchema = z.strictObject({
  items: z.array(feedbackSchema),
  counts: feedbackCountsSchema,
});
/** 脱敏的命中：形状同队列入队那条的 hits（编排者 2026-11-29 的改判），只在脱敏时带。 */
export const inspectionSchema = z.strictObject({
  hits: z.array(z.strictObject({ type: z.string().min(1), count: z.number().int().min(1) })),
});

/** 接受的回应：task 只有一个键 id；inspection 只在任务文本被脱敏时带。 */
export const acceptFeedbackResponseSchema = z.strictObject({
  item: feedbackSchema,
  task: z.strictObject({ id: uuid }),
  inspection: inspectionSchema.optional(),
});

/** 一段文字去掉首尾空白之后的码点数（规格的数法，一个四字节字符算一个）。 */
export function trimmedLength(text: string): number {
  return codepoints(text.trim());
}

/** 用例里的长度规矩：1 到 2000 个码点，不过回一句说明；过了回 undefined。 */
export function textProblem(text: string): string | undefined {
  // 空字符库收不了（Postgres 的文本不许带 U+0000）：在这里拦成 400，不让它到写库那一步炸成 500
  //（2026-12-03 T-0093 审查 D-03；六个文字字段都过这一道）。
  if (text.includes("\u0000")) return "不能含空字符";
  const length = trimmedLength(text);
  if (length < 1) return "不能是空的";
  if (length > TEXT_MAX_CODEPOINTS) return `最多 ${String(TEXT_MAX_CODEPOINTS)} 个码点`;
  return undefined;
}

/** 接受进队列时任务的判重键（规格 FB-23）：`feedback:<意见编号>`。写和读只经这两个函数，别处不拼这个串。 */
const DEDUPE_PREFIX = "feedback:";

export function dedupeKeyOf(itemId: string): string {
  return `${DEDUPE_PREFIX}${itemId}`;
}

/** 判重键指着哪条意见；不是这个记法（别的来源、键不是编号）回 undefined。 */
export function itemIdOfDedupeKey(dedupeKey: string): string | undefined {
  if (!dedupeKey.startsWith(DEDUPE_PREFIX)) return undefined;
  const itemId = dedupeKey.slice(DEDUPE_PREFIX.length);
  return uuid.safeParse(itemId).success ? itemId : undefined;
}
