import { describe, expect, it } from "vitest";
import type { MyFeedbackItem } from "./my-feedback.ts";
import {
  draftFromEntry,
  explainPortalFailure,
  isDefaultEntry,
  parseEntryDraft,
  previewEntryUrl,
} from "./portal-entry-draft.ts";
import {
  DONE_REMINDER_WINDOW_MS,
  mergeFeedbackTargetOptions,
  recordDismissedDoneFeedback,
  selectPortalFeedbackReminder,
  sortDrawerFeedbackItems,
} from "./portal-feedback.ts";
import { DEFAULT_ENTRY_CONFIG } from "./portal.ts";

describe("入口编辑草稿校验与业务域分组规则（AP-02、AP-06、AP-07）", () => {
  it("默认草稿通过校验并回落 /<slug>/ 预览；仅修改 category 时 isDefaultEntry 判为非默认", () => {
    const draft = draftFromEntry(DEFAULT_ENTRY_CONFIG);
    expect(isDefaultEntry(DEFAULT_ENTRY_CONFIG)).toBe(true);
    expect(isDefaultEntry({ ...DEFAULT_ENTRY_CONFIG, category: "销售与合同" })).toBe(false);
    expect(previewEntryUrl("Demo-App", draft)).toBe("/demo-app/");
    expect(parseEntryDraft(draft)).toEqual({ ok: true, value: DEFAULT_ENTRY_CONFIG });
  });

  it("category 自动剥离首尾空白，校验 <= 32 Unicode 码点并拒绝控制字符", () => {
    const base = draftFromEntry(DEFAULT_ENTRY_CONFIG);
    const trimmed = parseEntryDraft({ ...base, category: "  销售与合同  " });
    expect(trimmed).toEqual({
      ok: true,
      value: { ...DEFAULT_ENTRY_CONFIG, category: "销售与合同" },
    });

    const blankToEmpty = parseEntryDraft({ ...base, category: "   " });
    expect(blankToEmpty).toEqual({
      ok: true,
      value: { ...DEFAULT_ENTRY_CONFIG, category: "" },
    });

    const exact32 = parseEntryDraft({ ...base, category: "域".repeat(32) });
    expect(exact32.ok).toBe(true);

    const exact32Emoji = parseEntryDraft({ ...base, category: "🛰".repeat(32) });
    expect(exact32Emoji.ok).toBe(true);

    const over32 = parseEntryDraft({ ...base, category: "域".repeat(33) });
    expect(over32.ok).toBe(false);
    if (!over32.ok) expect(over32.errors.category).toContain("32");

    for (const ctrl of ["销售\n合同", "销售\t合同", "销售\u0000合同", "销售\u2028合同"]) {
      const bad = parseEntryDraft({ ...base, category: ctrl });
      expect(bad.ok, ctrl).toBe(false);
      if (!bad.ok) expect(bad.errors.category).toContain("控制字符");
    }
  });

  it("子路径模式拦截非法字符与保留前缀，外部链接模式拦截公网明文 http", () => {
    const base = draftFromEntry(DEFAULT_ENTRY_CONFIG);
    const reserved = parseEntryDraft({ ...base, subpath: "api/demo" });
    expect(reserved.ok).toBe(false);
    if (!reserved.ok) expect(reserved.errors.subpath).toContain("保留前缀");

    const clean = parseEntryDraft({
      ...base,
      subpath: "team/crm",
      externalUrl: "https://ignored.example.com/",
    });
    expect(clean).toEqual({
      ok: true,
      value: { ...DEFAULT_ENTRY_CONFIG, subpath: "team/crm", externalUrl: "" },
    });

    const extBase = { ...base, entryMode: "external" as const };
    expect(parseEntryDraft({ ...extBase, externalUrl: "https://app.example.com/" }).ok).toBe(true);
    expect(parseEntryDraft({ ...extBase, externalUrl: "http://localhost:3000/" }).ok).toBe(true);
    expect(parseEntryDraft({ ...extBase, externalUrl: "http://app.example.com/" }).ok).toBe(false);
  });

  it("校验简介码点上限、排序权重与 Portal 专属错误翻译", () => {
    const base = draftFromEntry(DEFAULT_ENTRY_CONFIG);
    expect(parseEntryDraft({ ...base, description: "字".repeat(201) }).ok).toBe(false);
    expect(parseEntryDraft({ ...base, sortOrderText: "10001" }).ok).toBe(false);

    expect(
      explainPortalFailure({
        status: 409,
        code: "portal_subpath_taken",
        message: "taken",
        requestId: "r-1",
      }).title,
    ).toBe("子路径已被占用");
    expect(
      explainPortalFailure({
        status: 400,
        code: "portal_subpath_reserved",
        message: "reserved",
        requestId: "r-2",
      }).title,
    ).toBe("子路径命中保留前缀");
    expect(
      explainPortalFailure({
        status: 400,
        code: "portal_insecure_entry_url",
        message: "insecure",
        requestId: "r-3",
      }).title,
    ).toBe("外部链接不安全");
  });
});

function makeFeedbackItem(
  overrides: Partial<MyFeedbackItem> & Pick<MyFeedbackItem, "id" | "status">,
): MyFeedbackItem {
  return {
    id: overrides.id,
    projectId: overrides.projectId ?? "proj-1",
    type: overrides.type ?? "bug",
    text: overrides.text ?? "示例意见",
    status: overrides.status,
    likeCount: overrides.likeCount ?? 0,
    liked: overrides.liked ?? false,
    taskId: overrides.taskId ?? "",
    mergeCommit: overrides.mergeCommit ?? "",
    createdById: overrides.createdById ?? "u-1",
    createdAt: overrides.createdAt ?? "2026-12-11T10:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-11T10:00:00.000Z",
    posts: overrides.posts ?? [],
  };
}

describe("门户意见提醒条与抽屉排序纯规则（2026-12-11 T-0124 设计 §4.2..§4.3）", () => {
  const now = Date.parse("2026-12-11T12:00:00.000Z");

  it("sortDrawerFeedbackItems 将 questioned 置顶并保持组内相对次序", () => {
    const items = [
      makeFeedbackItem({ id: "fb-pending", status: "pending" }),
      makeFeedbackItem({ id: "fb-q1", status: "questioned" }),
      makeFeedbackItem({ id: "fb-done", status: "done" }),
      makeFeedbackItem({ id: "fb-q2", status: "questioned" }),
    ];
    expect(sortDrawerFeedbackItems(items).map((i) => i.id)).toEqual([
      "fb-q1",
      "fb-q2",
      "fb-pending",
      "fb-done",
    ]);
  });

  it("selectPortalFeedbackReminder 优先提示 questioned，无 questioned 时提示 7 天内未关闭的 done", () => {
    const questionedItem = makeFeedbackItem({
      id: "fb-q",
      status: "questioned",
      posts: [
        {
          id: "p-1",
          kind: "answer",
          text: "请补充触发报错的单据编号",
          createdById: "admin-1",
          at: "2026-12-11T11:00:00.000Z",
        },
      ],
    });
    const recentDone = makeFeedbackItem({
      id: "fb-done-recent",
      status: "done",
      updatedAt: new Date(now - 2 * 3600_000).toISOString(),
    });
    const staleDone = makeFeedbackItem({
      id: "fb-done-old",
      status: "done",
      updatedAt: new Date(now - DONE_REMINDER_WINDOW_MS - 1000).toISOString(),
    });

    const first = selectPortalFeedbackReminder([recentDone, questionedItem], new Set(), now);
    expect(first).toMatchObject({
      kind: "questioned",
      count: 1,
      promptText: "请补充触发报错的单据编号",
    });

    const second = selectPortalFeedbackReminder([staleDone, recentDone], new Set(), now);
    expect(second).toMatchObject({ kind: "done", count: 1, target: { id: "fb-done-recent" } });

    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const dismissed = recordDismissedDoneFeedback(["fb-done-recent"], storage);
    expect(
      selectPortalFeedbackReminder([staleDone, recentDone], new Set(dismissed), now),
    ).toBeNull();
  });

  it("mergeFeedbackTargetOptions 去重合并门户应用与可见工程清单", () => {
    const merged = mergeFeedbackTargetOptions(
      [{ projectId: "p-1", displayName: "合同应用", slug: "crm" }],
      [
        {
          id: "p-1",
          slug: "crm",
          displayName: "合同应用",
          avatar: "",
          createdById: "u-1",
          createdAt: "2026-12-11T00:00:00.000Z",
          updatedAt: "2026-12-11T00:00:00.000Z",
        },
        {
          id: "p-2",
          slug: "unpub-tool",
          displayName: "在研工具",
          avatar: "",
          createdById: "u-1",
          createdAt: "2026-12-11T00:00:00.000Z",
          updatedAt: "2026-12-11T00:00:00.000Z",
        },
      ],
    );
    expect(merged).toEqual([
      { id: "p-1", label: "合同应用" },
      { id: "p-2", label: "在研工具" },
    ]);
  });
});
