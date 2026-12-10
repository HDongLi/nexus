import { describe, expect, it } from "vitest";
import { feedbackErrorCodes } from "./codes.ts";
import {
  RATE_WINDOW_MS,
  TEXT_MAX_CODEPOINTS,
  createFeedbackRequest,
  dedupeKeyOf,
  feedbackSchema,
  itemIdOfDedupeKey,
  listFeedbackQuery,
  postKindSchema,
  postSchema,
  publicFeedbackSchema,
  publicPostKindSchema,
  publicPostSchema,
  setLikeRequest,
  textProblem,
  trimmedLength,
} from "./schemas.ts";

/**
 * 文本规则与两个响应形状（规格 FB-02、FB-09、FB-15 的单元那一半；设计 11「验证」的单元那一行）：表驱动，不碰数据库。
 */

const keysOf = (schema: { shape: Record<string, unknown> }): string[] =>
  Object.keys(schema.shape).sort();
const HAN = "字".repeat(2000);

describe("正文的长度（FB-09、FB-13、FB-18 到 FB-21）", () => {
  it("2000 个码点通过，2001 个不通过，全空白不通过；一个四字节字符算一个", () => {
    expect(TEXT_MAX_CODEPOINTS).toBe(2000);
    expect(textProblem(HAN)).toBeUndefined();
    expect(textProblem(`${HAN}字`)).toBe("最多 2000 个码点");
    expect(textProblem("")).toBe("不能是空的");
    expect(textProblem("  \n\t")).toBe("不能是空的");
    expect(trimmedLength(`${"😀".repeat(2000)}`)).toBe(2000);
    expect(textProblem("😀".repeat(2000))).toBeUndefined();
    expect(textProblem("😀".repeat(2001))).toBe("最多 2000 个码点");
  });

  it("按去掉首尾空白后的长度算，首尾空白不算", () => {
    expect(trimmedLength(`  ${HAN}  `)).toBe(2000);
    expect(textProblem(`  ${HAN}  `)).toBeUndefined();
    expect(textProblem(`  ${HAN}字  `)).toBe("最多 2000 个码点");
  });

  it("带空字符（U+0000）不过，说明是「不能含空字符」（审查 D-03：库收不了，原先到写库才炸成 500）", () => {
    expect(textProblem("a\u0000b")).toBe("不能含空字符");
    expect(textProblem("\u0000")).toBe("不能含空字符");
    expect(textProblem("a\u0000")).toBe("不能含空字符");
    expect(textProblem("a\u0001b")).toBeUndefined();
  });
});

describe("判重键的记法（FB-23）", () => {
  const itemId = "10000000-0000-4000-8000-000000000001";

  it("写出来是 feedback:<意见编号>；读回去是那个编号；不是这个记法的回 undefined", () => {
    expect(dedupeKeyOf(itemId)).toBe(`feedback:${itemId}`);
    expect(itemIdOfDedupeKey(dedupeKeyOf(itemId))).toBe(itemId);
    expect(itemIdOfDedupeKey("")).toBeUndefined();
    expect(itemIdOfDedupeKey("deploy:1")).toBeUndefined();
    expect(itemIdOfDedupeKey("feedback:not-a-uuid")).toBeUndefined();
    // 前缀对但后面还拖着东西的也不认。
    expect(itemIdOfDedupeKey(`feedback:${itemId}x`)).toBeUndefined();
  });
});

describe("两个响应形状（FB-15、设计 2B §5.2）", () => {
  it("Feedback 十五个属性（原十三键必填 + sourceNode/remoteFeedbackId 可选），两套只差 posts 一项", () => {
    const fifteen = [
      "id",
      "projectId",
      "createdById",
      "type",
      "text",
      "status",
      "taskId",
      "mergeCommit",
      "likeCount",
      "liked",
      "sourceNode",
      "remoteFeedbackId",
      "createdAt",
      "updatedAt",
      "posts",
    ];
    expect(Object.keys(feedbackSchema.shape)).toEqual(fifteen);
    expect(Object.keys(publicFeedbackSchema.shape)).toEqual(fifteen);
    expect(postKindSchema.options).toEqual(["user", "answer", "notice", "internal"]);
    expect(publicPostKindSchema.options).toEqual(["user", "answer", "notice"]);
    // 两套的 posts 元素各自就是那两个 kind 的枚举。
    expect(feedbackSchema.shape.posts.element).toBe(postSchema);
    expect(publicFeedbackSchema.shape.posts.element).toBe(publicPostSchema);
    expect(keysOf(publicPostSchema)).toEqual(["at", "createdById", "id", "kind", "text"]);
  });

  it("枚举钉住：type 三值、status 五值", () => {
    expect(feedbackSchema.shape.type.options).toEqual(["bug", "idea", "question"]);
    expect(feedbackSchema.shape.status.options).toEqual([
      "pending",
      "questioned",
      "queued",
      "done",
      "rejected",
    ]);
  });
});

describe("请求体是严格对象（FB-02）", () => {
  it("提交：多一个键（status、taskId、likes、createdById）都不合", () => {
    const good = { projectId: "p", type: "bug", text: "x" };
    expect(createFeedbackRequest.safeParse({ ...good, status: "done" }).success).toBe(false);
    expect(createFeedbackRequest.safeParse({ ...good, taskId: "t" }).success).toBe(false);
    expect(createFeedbackRequest.safeParse({ ...good, likes: 3 }).success).toBe(false);
    expect(createFeedbackRequest.safeParse({ ...good, createdById: "u" }).success).toBe(false);
    expect(createFeedbackRequest.safeParse({ ...good, type: "urgent" }).success).toBe(false);
    expect(setLikeRequest.safeParse({ liked: "yes" }).success).toBe(false);
    expect(setLikeRequest.safeParse({ liked: true }).success).toBe(true);
  });

  it("查询串：四个都可省，给了就要对形状，别的键不合", () => {
    expect(listFeedbackQuery.safeParse({}).success).toBe(true);
    expect(
      listFeedbackQuery.safeParse({ status: "done", type: "bug", sourceNode: "prod-alpha" })
        .success,
    ).toBe(true);
    expect(listFeedbackQuery.safeParse({ sourceNode: "" }).success).toBe(false);
    expect(listFeedbackQuery.safeParse({ status: "finished" }).success).toBe(false);
    expect(listFeedbackQuery.safeParse({ page: 2 }).success).toBe(false);
  });
});

describe("五个码的常量（FB-04、设计 2B §4.3）与初值", () => {
  it("码名照 <模块>_<情形>，窗口 60 秒", () => {
    expect(feedbackErrorCodes).toEqual({
      notPending: "feedback_not_pending",
      itemQueued: "feedback_item_queued",
      rateLimited: "feedback_rate_limited",
      textBlocked: "feedback_text_blocked",
      managedOnDev: "feedback_managed_on_dev",
    });
    expect(RATE_WINDOW_MS).toBe(60_000);
  });
});
