import { describe, expect, it } from "vitest";
import {
  EMPTY_FILTER,
  FEEDBACK_TEXT_MAX_CODEPOINTS,
  PUBLIC_KIND_LABELS,
  applyLikeToItems,
  canReply,
  codepointLength,
  explainLikeFailure,
  explainReplyFailure,
  explainSubmitFailure,
  filterMyFeedback,
  prependMyItem,
  projectGoneForUser,
  publicPostAuthor,
  publicTimelinePosts,
  reopensOnReply,
  replaceMyItem,
  replyButtonLabel,
  replyHintFor,
  statusContextNote,
  submitProjectProblem,
  type MyFeedbackItem,
  type PublicFeedbackPost,
} from "./my-feedback.ts";
import type { Person } from "./people.ts";
import type { Project } from "./projects.ts";

const PROJECT_A = "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
const PROJECT_B = "2a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
const AUTHOR = "3a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
const ADMIN = "4a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";

const post = (patch: Partial<PublicFeedbackPost> = {}): PublicFeedbackPost => ({
  id: "5a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
  kind: "user",
  createdById: AUTHOR,
  text: "补充一条说明",
  at: "2026-12-06T10:00:00.000Z",
  ...patch,
});

const item = (patch: Partial<MyFeedbackItem> = {}): MyFeedbackItem => ({
  id: "6a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
  projectId: PROJECT_A,
  createdById: AUTHOR,
  type: "bug",
  text: "提交按钮在窄屏下偏左",
  status: "pending",
  taskId: "",
  mergeCommit: "",
  likeCount: 0,
  liked: false,
  createdAt: "2026-12-06T10:00:00.000Z",
  updatedAt: "2026-12-06T10:00:00.000Z",
  posts: [],
  ...patch,
});

const person = (id: string, patch: Partial<Person> = {}): Person =>
  ({
    id,
    username: "reviewer",
    displayName: "",
    isAdmin: true,
    ...patch,
  }) as Person;

const project = (id: string, patch: Partial<Project> = {}): Project =>
  ({ id, slug: "demo", displayName: "演示工程", ...patch }) as Project;

describe("公开时间线类型与防御过滤（规格 FB-15）", () => {
  it("公开记录类型只包含留言、答复、通知，不含内部备注", () => {
    expect(PUBLIC_KIND_LABELS).toEqual({
      user: "留言",
      answer: "答复",
      notice: "通知",
    });
    expect(Object.keys(PUBLIC_KIND_LABELS)).not.toContain("internal");
  });

  it("按时间旧的在前稳定排序，并在运行时兜底滤掉 internal", () => {
    const early = post({ id: "a".repeat(8), at: "2026-12-06T10:01:00.000Z", kind: "answer" });
    const same1 = post({ id: "b".repeat(8), at: "2026-12-06T10:03:00.000Z", kind: "user" });
    const same2 = post({
      id: "c".repeat(8),
      at: "2026-12-06T10:03:00.000Z",
      kind: "notice",
      createdById: null,
    });
    const sneakyInternal = {
      ...post({ id: "d".repeat(8), at: "2026-12-06T10:02:00.000Z", text: "不该外露的内部备注" }),
      kind: "internal",
    } as unknown as PublicFeedbackPost;

    const input = [same1, sneakyInternal, same2, early];
    const snapshot = [...input];
    expect(publicTimelinePosts(input)).toEqual([early, same1, same2]);
    expect(input).toEqual(snapshot);
  });
});

describe("表单校验与码点计数（规格 FB-09、FB-13）", () => {
  it("码点计数先去首尾空白，四字节字符算一个", () => {
    expect(codepointLength("   ")).toBe(0);
    expect(codepointLength("  你好  ")).toBe(2);
    expect(codepointLength("𝄞".repeat(FEEDBACK_TEXT_MAX_CODEPOINTS))).toBe(
      FEEDBACK_TEXT_MAX_CODEPOINTS,
    );
  });

  it("工程必选", () => {
    expect(submitProjectProblem("")).toBe("先选一个工程。");
    expect(submitProjectProblem("   ")).toBe("先选一个工程。");
    expect(submitProjectProblem(PROJECT_A)).toBeNull();
  });
});

describe("本地筛选我的意见（规格 FB-11）", () => {
  const a = item({ id: "1", projectId: PROJECT_A, status: "pending", type: "bug" });
  const b = item({ id: "2", projectId: PROJECT_B, status: "done", type: "idea" });
  const c = item({ id: "3", projectId: PROJECT_A, status: "rejected", type: "question" });
  const all = [a, b, c];

  it("空筛选原序返回全部", () => {
    expect(filterMyFeedback(all, EMPTY_FILTER)).toEqual(all);
  });

  it("按工程、状态、类型单独或组合筛选，不改变顺序", () => {
    expect(filterMyFeedback(all, { ...EMPTY_FILTER, projectId: PROJECT_A })).toEqual([a, c]);
    expect(filterMyFeedback(all, { ...EMPTY_FILTER, status: "done" })).toEqual([b]);
    expect(filterMyFeedback(all, { ...EMPTY_FILTER, type: "question" })).toEqual([c]);
    expect(filterMyFeedback(all, { projectId: PROJECT_A, status: "pending", type: "bug" })).toEqual(
      [a],
    );
    expect(filterMyFeedback(all, { ...EMPTY_FILTER, status: "queued" })).toEqual([]);
  });
});

describe("时间线作者显示", () => {
  const people = [
    person(ADMIN, { username: "admin", displayName: "值班管理员" }),
    person("9a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d", { username: "lisi", displayName: "" }),
  ];

  it("平台通知显示「平台」，本人留言显示「我」，答复查同事名录并兜底已停用与未加载", () => {
    expect(publicPostAuthor(post({ kind: "notice", createdById: null }), AUTHOR, people)).toBe(
      "平台",
    );
    expect(publicPostAuthor(post({ kind: "answer", createdById: null }), AUTHOR, people)).toBe(
      "研发工作台",
    );
    expect(publicPostAuthor(post({ kind: "user", createdById: AUTHOR }), AUTHOR, people)).toBe(
      "我",
    );
    expect(publicPostAuthor(post({ kind: "answer", createdById: AUTHOR }), AUTHOR, people)).toBe(
      "我",
    );
    expect(publicPostAuthor(post({ kind: "answer", createdById: ADMIN }), AUTHOR, people)).toBe(
      "值班管理员",
    );
    expect(
      publicPostAuthor(
        post({ kind: "answer", createdById: "9a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d" }),
        AUTHOR,
        people,
      ),
    ).toBe("lisi");
    expect(
      publicPostAuthor(
        post({ kind: "answer", createdById: "ffffffff-5e6f-4a5b-8c9d-0e1f2a3b4c5d" }),
        AUTHOR,
        people,
      ),
    ).toBe("ffffffff（已停用）");
    expect(publicPostAuthor(post({ kind: "answer", createdById: ADMIN }), AUTHOR, undefined)).toBe(
      "处理人",
    );
  });
});

describe("追加留言与重开规则（规格 FB-14）", () => {
  it("追问中、完结、已驳回会触发重开，待分拣和已进队列不会", () => {
    expect(reopensOnReply("questioned")).toBe(true);
    expect(reopensOnReply("done")).toBe(true);
    expect(reopensOnReply("rejected")).toBe(true);
    expect(reopensOnReply("pending")).toBe(false);
    expect(reopensOnReply("queued")).toBe(false);
  });

  it("已进队列不能追加留言，其余四个状态允许", () => {
    expect(canReply("queued")).toBe(false);
    expect(canReply("pending")).toBe(true);
    expect(canReply("questioned")).toBe(true);
    expect(canReply("done")).toBe(true);
    expect(canReply("rejected")).toBe(true);
  });

  it("按钮文案与提示明确告知是否自动重开", () => {
    expect(replyButtonLabel("pending")).toBe("发送留言");
    expect(replyButtonLabel("questioned")).toBe("发送留言并重开");
    expect(replyButtonLabel("done")).toBe("发送留言并重开");
    expect(replyButtonLabel("rejected")).toBe("发送留言并重开");
    expect(replyHintFor("done")).toContain("自动重开");
    expect(replyHintFor("pending")).not.toContain("自动重开");
    expect(statusContextNote("pending")).toBeNull();
    expect(statusContextNote("queued")).toContain("另提一条");
    expect(statusContextNote("questioned")).toContain("自动重开");
  });
});

describe("列表更新与工程可见性辅助", () => {
  it("projectGoneForUser 只在工程清单到达后下结论", () => {
    expect(projectGoneForUser(item(), undefined)).toBe(false);
    expect(projectGoneForUser(item(), [project(PROJECT_A)])).toBe(false);
    expect(projectGoneForUser(item(), [project(PROJECT_B)])).toBe(true);
  });

  it("prependMyItem 插入头部、已存在时原位替换", () => {
    const old1 = item({ id: "1" });
    const created = item({ id: "2", text: "新意见" });
    expect(prependMyItem([old1], created)).toEqual([created, old1]);
    const updated = item({ id: "1", text: "改过" });
    expect(prependMyItem([old1, created], updated)).toEqual([updated, created]);
  });

  it("replaceMyItem 与 applyLikeToItems 原位更新不改次序", () => {
    const a = item({ id: "1", likeCount: 0, liked: false });
    const b = item({ id: "2", likeCount: 1, liked: true });
    expect(replaceMyItem([a, b], { ...b, status: "pending" })).toEqual([
      a,
      { ...b, status: "pending" },
    ]);
    expect(applyLikeToItems([a, b], "1", { likeCount: 1, liked: true })).toEqual([
      { ...a, likeCount: 1, liked: true },
      b,
    ]);
  });
});

describe("错误翻译（规格 FB-04、FB-09、FB-12、FB-14）", () => {
  it("提交与点赞的 404 给出贴合场景的中文说明，不带请求号", () => {
    const submit404 = explainSubmitFailure({
      status: 404,
      code: "not_found",
      message: "没有这个工程",
      requestId: "req-1",
    });
    expect(submit404.title).toBe("找不到这个工程");
    expect(submit404.requestId).toBeUndefined();

    const like404 = explainLikeFailure({
      status: 404,
      code: "not_found",
      message: "没有这条意见",
      requestId: "req-2",
    });
    expect(like404.title).toBe("暂时不能点赞");
  });

  it("限频 429、已进队列 409、服务端 500 翻译准确并保留 500 请求号", () => {
    const rate = explainSubmitFailure(
      { status: 429, code: "feedback_rate_limited", message: "too fast", requestId: "req-429" },
      { retryAfterSeconds: 42 },
    );
    expect(rate.title).toBe("提得太快了");
    expect(rate.detail).toContain("42 秒后");

    const queued = explainReplyFailure({
      status: 409,
      code: "feedback_item_queued",
      message: "queued",
      requestId: "req-409",
    });
    expect(queued.title).toBe("意见已经在队列里");

    const boom = explainReplyFailure({
      status: 500,
      code: "internal_error",
      message: "boom",
      requestId: "req-500",
    });
    expect(boom.title).toBe("服务器出了问题");
    expect(boom.requestId).toBe("req-500");
  });
});
