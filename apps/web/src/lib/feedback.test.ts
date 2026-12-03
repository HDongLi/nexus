import { describe, expect, it } from "vitest";
import {
  acceptBody,
  armedKey,
  ARMING_ACTIONS,
  armedSentencesOf,
  acceptSentence,
  acceptTextProblem,
  accountName,
  badgeInfo,
  blockedHitsLine,
  countBadges,
  EMPTY_FILTER,
  feedbackListKey,
  feedbackQuery,
  FEEDBACK_TEXT_MAX_CODEPOINTS,
  filterActive,
  KIND_LABELS,
  postAuthor,
  projectNameOf,
  projectGone,
  REJECT_SENTENCE,
  replaceItem,
  requiredTextProblem,
  STATUS_INFO,
  timelinePosts,
  TYPE_LABELS,
  type Feedback,
  type FeedbackPost,
} from "./feedback.ts";
import type { Account } from "./people.ts";
import type { Project } from "./projects.ts";

const PROJECT_A = "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
const PROJECT_B = "2a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
const AUTHOR = "3a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
const ADMIN = "4a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";

const post = (patch: Partial<FeedbackPost> = {}): FeedbackPost => ({
  id: "5a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
  kind: "user",
  createdById: AUTHOR,
  text: "一句话",
  at: "2026-12-03T10:00:00.000Z",
  ...patch,
});

const item = (patch: Partial<Feedback> = {}): Feedback => ({
  id: "6a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
  projectId: PROJECT_A,
  createdById: AUTHOR,
  type: "bug",
  text: "登录页的标题歪了",
  status: "pending",
  taskId: "",
  mergeCommit: "",
  likeCount: 0,
  liked: false,
  createdAt: "2026-12-03T10:00:00.000Z",
  updatedAt: "2026-12-03T10:00:00.000Z",
  posts: [],
  ...patch,
});

const account = (id: string, patch: Partial<Account> = {}): Account =>
  ({
    id,
    username: "someone",
    displayName: "",
    isAdmin: false,
    isDisabled: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...patch,
  }) as Account;

const project = (id: string, patch: Partial<Project> = {}): Project =>
  ({ id, slug: "demo", displayName: "演示工程", ...patch }) as Project;

describe("标签表（规格 FB-16、术语）", () => {
  it("五个状态各有词和色；词互相不同", () => {
    const statuses = Object.keys(STATUS_INFO);
    expect(statuses.sort()).toEqual(["done", "pending", "questioned", "queued", "rejected"]);
    expect(new Set(Object.values(STATUS_INFO).map((info) => info.label)).size).toBe(5);
    expect(STATUS_INFO.pending).toEqual({ tone: "warn", label: "待分拣" });
    expect(STATUS_INFO.done).toEqual({ tone: "ok", label: "完结" });
  });

  it("三个类型、四种记录各有自己的词", () => {
    expect(TYPE_LABELS).toEqual({ bug: "问题", idea: "想法", question: "咨询" });
    expect(KIND_LABELS).toEqual({
      user: "留言",
      answer: "答复",
      notice: "通知",
      internal: "内部备注",
    });
  });
});

describe("筛选到查询串（规格 FB-31）", () => {
  it.each([
    [EMPTY_FILTER, {}],
    [{ projectId: PROJECT_A, status: "", type: "" }, { projectId: PROJECT_A }],
    [{ projectId: "", status: "pending", type: "" }, { status: "pending" }],
    [{ projectId: "", status: "", type: "idea" }, { type: "idea" }],
    [
      { projectId: PROJECT_B, status: "queued", type: "question" },
      { projectId: PROJECT_B, status: "queued", type: "question" },
    ],
    // 不在词表里的值当没选：不去问接口要一个「请求不合法」。
    [{ projectId: "", status: "urgent", type: "" }, {}],
    [{ projectId: "", status: "", type: "" }, {}],
  ] as const)("%j → %j", (filter, query) => {
    expect(feedbackQuery(filter)).toEqual(query);
    // 「全部」的键不出现（契约是严格对象，带空串回 400）。
    for (const key of Object.keys(query))
      expect(Object.hasOwn(feedbackQuery(filter), key)).toBe(true);
  });

  it("有没有筛选生效；清单的键跟着筛选变", () => {
    expect(filterActive(EMPTY_FILTER)).toBe(false);
    expect(filterActive({ projectId: "", status: "", type: "bug" })).toBe(true);
    expect(feedbackListKey(EMPTY_FILTER)).toEqual(["feedback", "list", "", "", ""]);
    expect(feedbackListKey({ ...EMPTY_FILTER, status: "done" })).toEqual([
      "feedback",
      "list",
      "",
      "done",
      "",
    ]);
  });
});

describe("时间线（规格「几样形状」：旧的在前）", () => {
  it("按时刻排；乱序给的也排成旧的在前", () => {
    const late = post({ at: "2026-12-03T10:05:00.000Z", kind: "notice", createdById: null });
    const early = post({ at: "2026-12-03T10:01:00.000Z" });
    const middle = post({ at: "2026-12-03T10:03:00.000Z", kind: "answer", createdById: ADMIN });
    expect(timelinePosts([late, early, middle])).toEqual([early, middle, late]);
  });

  it("同一时刻的几条保持接口给的次序（库发的序号排的，时刻分不出先后）", () => {
    const first = post({ id: "a".repeat(8), text: "第一" });
    const second = post({ id: "b".repeat(8), text: "第二", kind: "answer", createdById: ADMIN });
    const third = post({ id: "c".repeat(8), text: "第三" });
    expect(timelinePosts([first, second, third])).toEqual([first, second, third]);
    expect(timelinePosts([third, first, second])).toEqual([third, first, second]);
  });

  it("不改原数组", () => {
    const posts = [post({ at: "2026-12-03T10:05:00.000Z" }), post()];
    const copy = [...posts];
    timelinePosts(posts);
    expect(posts).toEqual(copy);
  });
});

describe("码点数的校验（规格 FB-09、FB-19 到 FB-21）", () => {
  const limit = "a".repeat(FEEDBACK_TEXT_MAX_CODEPOINTS);
  const over = `${limit}a`;

  it.each([
    ["", "先写一句。"],
    ["   \n ", "先写一句。"],
    ["有内容", null],
    [limit, null],
    [over, `太长：最多 ${String(FEEDBACK_TEXT_MAX_CODEPOINTS)} 个字。`],
    // 四字节字符算一个码点，同服务器的数法。
    ["𝄞".repeat(FEEDBACK_TEXT_MAX_CODEPOINTS), null],
    [
      "𝄞".repeat(FEEDBACK_TEXT_MAX_CODEPOINTS + 1),
      `太长：最多 ${String(FEEDBACK_TEXT_MAX_CODEPOINTS)} 个字。`,
    ],
  ] as const)("必填的文字 %j → %j", (text, problem) => {
    expect(requiredTextProblem(text)).toBe(problem);
  });

  it("接受时的说明：留空用原文不算问题；写了同上限制", () => {
    expect(acceptTextProblem("")).toBeNull();
    expect(acceptTextProblem("  ")).toBeNull();
    expect(acceptTextProblem(limit)).toBeNull();
    expect(acceptTextProblem(over)).toBe(
      `太长：最多 ${String(FEEDBACK_TEXT_MAX_CODEPOINTS)} 个字。`,
    );
  });

  it("接受的请求体：去掉首尾空白，空着就不带 text 这个键", () => {
    expect(acceptBody("")).toEqual({});
    expect(Object.hasOwn(acceptBody("   "), "text")).toBe(false);
    expect(acceptBody("  改写后的说明  ")).toEqual({ text: "改写后的说明" });
  });
});

describe("确认态的句子和行下的处境（规格 FB-41、设计 11「页面」）", () => {
  it("接受：带上工程名", () => {
    expect(acceptSentence("演示工程")).toBe("会在工程 演示工程 的队列里入一条任务");
    expect(REJECT_SENTENCE).toBe("提交人会看到理由，不能收回");
  });

  it("422 的命中：类型和次数列成一行；服务器没给就如实说", () => {
    expect(
      blockedHitsLine([
        { type: "github-token", count: 2 },
        { type: "jwt", count: 1 },
      ]),
    ).toBe("github-token × 2、jwt × 1");
    expect(blockedHitsLine([])).toBe("服务器没有说明命中了什么");
  });
});

describe("徽章和计数（规格 FB-32、设计 11 裁决 1）", () => {
  it.each([
    [0, 0, null],
    [3, 0, { tone: "warn", label: "待分拣 3", title: "待分拣 3 · 追问中 0" }],
    [2, 5, { tone: "warn", label: "待分拣 2", title: "待分拣 2 · 追问中 5" }],
    [0, 1, { tone: "neutral", label: "追问中 1", title: "待分拣 0 · 追问中 1" }],
  ] as const)("待分拣 %i、追问中 %i → %j", (pending, questioned, info) => {
    expect(badgeInfo({ pending, questioned })).toEqual(info);
  });

  it("页面上两个数并排，零也照实显示", () => {
    expect(countBadges({ pending: 4, questioned: 0 })).toEqual([
      { tone: "warn", label: "待分拣 4" },
      { tone: "neutral", label: "追问中 0" },
    ]);
  });
});

describe("名字另问工程模块和身份模块（规格 FB-39）", () => {
  const accounts = [
    account(AUTHOR, { username: "zhang", displayName: "张三" }),
    account(ADMIN, { username: "admin", displayName: "" }),
  ];

  it("提交人：显示名，空则用户名；清单没到才叫取不到；不在清单里是账号已删除（编号前八位）", () => {
    expect(accountName(AUTHOR, accounts)).toBe("张三");
    expect(accountName(ADMIN, accounts)).toBe("admin");
    expect(accountName(AUTHOR, undefined)).toBe("（提交人名取不到）");
    expect(accountName("ffffffff-5e6f-4a5b-8c9d-0e1f2a3b4c5d", accounts)).toBe(
      "ffffffff（账号已删除）",
    );
  });

  it("时间线是谁写的：平台写的通知没有作者", () => {
    expect(postAuthor(post({ createdById: null, kind: "notice" }), accounts)).toBe("平台");
    expect(postAuthor(post(), accounts)).toBe("张三");
    expect(postAuthor(post({ createdById: ADMIN, kind: "internal" }), accounts)).toBe("admin");
  });

  it("工程名：显示名空着回落成短名；清单里没有是已删除；没到才叫取不到", () => {
    const projects = [project(PROJECT_A), project(PROJECT_B, { displayName: "" })];
    expect(projectNameOf(PROJECT_A, projects)).toBe("演示工程");
    expect(projectNameOf(PROJECT_B, projects)).toBe("demo");
    expect(projectNameOf(PROJECT_B, undefined)).toBe("（工程名取不到）");
    expect(projectNameOf("9a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d", projects)).toBe("（工程已删除）");
  });

  it("工程已删除只有清单到了才下结论", () => {
    expect(projectGone(item(), undefined)).toBe(false);
    expect(projectGone(item(), [project(PROJECT_A)])).toBe(false);
    expect(projectGone(item(), [project(PROJECT_B)])).toBe(true);
  });
});

describe("把动作带回的那条写回清单（规格 FB-42）", () => {
  it("已有的原位换掉、次序不动；不在清单里的什么都不做", () => {
    const a = item({ id: "a".repeat(8) });
    const b = item({ id: "b".repeat(8) });
    const changed = item({ id: "b".repeat(8), status: "queued", taskId: "c".repeat(8) });
    expect(replaceItem([a, b], changed)).toEqual([a, changed]);
    expect(replaceItem([a], changed)).toEqual([a]);
  });
});

describe("确认态那句的账（审查 D-01，2026-12-03）", () => {
  const A = "6a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";
  const B = "7a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";

  it("键是「编号:动作」：两颗钮各管各的那一句，同一条上互不覆盖", () => {
    expect(armedKey(A, "accept")).toBe(`${A}:accept`);
    expect(armedKey(A, "reject")).toBe(`${A}:reject`);
    expect(armedKey(A, "accept")).not.toBe(armedKey(B, "accept"));
    // 动作区卸载时按「编号:」这个前缀一并收掉：前缀恰好只盖住这一条。
    expect(armedKey(A, "reject").startsWith(`${A}:`)).toBe(true);
    expect(armedKey(B, "reject").startsWith(`${A}:`)).toBe(false);
  });

  it("会进确认态的只有接受、驳回", () => {
    expect(ARMING_ACTIONS).toEqual(["accept", "reject"]);
  });

  it("这一条常显的几句：接受在前、驳回在后；只有进了确认态的那几句；别条意见的不算；追问、备注永远不在里面", () => {
    const both = {
      [armedKey(A, "reject")]: "提交人会看到理由，不能收回",
      [armedKey(A, "accept")]: "会在工程 X 的队列里入一条任务",
    };
    expect(armedSentencesOf(both, A)).toEqual([
      "会在工程 X 的队列里入一条任务",
      "提交人会看到理由，不能收回",
    ]);
    expect(armedSentencesOf(both, B)).toEqual([]);
    expect(armedSentencesOf({ ...both, [armedKey(A, "question")]: "不该出现" }, A)).toEqual([
      "会在工程 X 的队列里入一条任务",
      "提交人会看到理由，不能收回",
    ]);
    expect(armedSentencesOf({}, A)).toEqual([]);
  });
});
