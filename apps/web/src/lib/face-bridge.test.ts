import { describe, expect, it } from "vitest";
import {
  BRIDGE_DEFAULT_TARGET,
  canJumpToDevWorkbench,
  collectFeedbackSourceNodes,
  explainBridgeFailure,
  formatFeedbackSourceLabel,
  formatSyncedSourceLabel,
  indexSyncedUsersById,
  isPlausibleBridgeTicket,
  openBlankBridgeTab,
  parseBridgeLoginHash,
  sanitizeBridgeTarget,
  settleBlankBridgeTab,
  type BridgePopupHandle,
} from "./face-bridge.ts";
import { EMPTY_FILTER, feedbackListKey, feedbackQuery, filterActive } from "./feedback.ts";
import { hasCrossFaceWriteback, type MyFeedbackItem } from "./my-feedback.ts";

describe("canJumpToDevWorkbench", () => {
  it("仅在 prod 模式且 targetDevOrigin 非空时开放跨面跳转入口", () => {
    expect(canJumpToDevWorkbench(undefined)).toBe(false);
    expect(
      canJumpToDevWorkbench({
        mode: "disabled",
        nodeId: null,
        targetDevOrigin: null,
        peerNodes: [],
      }),
    ).toBe(false);
    expect(
      canJumpToDevWorkbench({
        mode: "dev",
        nodeId: null,
        targetDevOrigin: null,
        peerNodes: ["prod-alpha"],
      }),
    ).toBe(false);
    expect(
      canJumpToDevWorkbench({
        mode: "prod",
        nodeId: "prod-alpha",
        targetDevOrigin: null,
        peerNodes: [],
      }),
    ).toBe(false);
    expect(
      canJumpToDevWorkbench({
        mode: "prod",
        nodeId: "prod-alpha",
        targetDevOrigin: "https://dev.example.test",
        peerNodes: [],
      }),
    ).toBe(true);
  });
});

describe("sanitizeBridgeTarget & parseBridgeLoginHash", () => {
  it("合法站内路径（含 /dev、/cybernetics、/projects、/system）原样保留，外域或自环回退 /dev", () => {
    expect(sanitizeBridgeTarget(undefined)).toBe(BRIDGE_DEFAULT_TARGET);
    expect(sanitizeBridgeTarget("")).toBe("/dev");
    expect(sanitizeBridgeTarget("/dev")).toBe("/dev");
    expect(sanitizeBridgeTarget("/cybernetics")).toBe("/cybernetics");
    expect(sanitizeBridgeTarget("/projects")).toBe("/projects");
    expect(sanitizeBridgeTarget("/projects?tab=all")).toBe("/projects?tab=all");
    expect(sanitizeBridgeTarget("/system")).toBe("/system");
    expect(sanitizeBridgeTarget("/")).toBe("/");
    expect(sanitizeBridgeTarget("https://evil.example/steal")).toBe("/dev");
    expect(sanitizeBridgeTarget("//evil.example/steal")).toBe("/dev");
    expect(sanitizeBridgeTarget("/\\evil.example")).toBe("/dev");
    expect(sanitizeBridgeTarget("/login")).toBe("/dev");
    expect(sanitizeBridgeTarget("/bridge/login#ticket=abc")).toBe("/dev");
    expect(sanitizeBridgeTarget("/api/v1/auth/me")).toBe("/dev");
  });

  it("解析 URL #fragment 中的一次性票据与安全站内 next，并校验票据长度区间", () => {
    const rawTicket = "nx_sso_abcdefghijklmnopqrstuvwxyz012345";
    expect(parseBridgeLoginHash(`#ticket=${rawTicket}&next=%2Fcybernetics`)).toEqual({
      ticket: rawTicket,
      nextPath: "/cybernetics",
    });
    expect(
      parseBridgeLoginHash(`#ticket=${rawTicket}&next=${encodeURIComponent("https://evil.test")}`),
    ).toEqual({
      ticket: rawTicket,
      nextPath: "/dev",
    });
    expect(parseBridgeLoginHash("")).toEqual({ ticket: "", nextPath: "/dev" });
    expect(isPlausibleBridgeTicket("")).toBe(false);
    expect(isPlausibleBridgeTicket("short")).toBe(false);
    expect(isPlausibleBridgeTicket(rawTicket)).toBe(true);
  });
});

describe("openBlankBridgeTab & settleBlankBridgeTab 同步手势开新标签协议（设计 §3）", () => {
  function makeFakePopup(initiallyClosed = false) {
    let closed = initiallyClosed;
    const replacedUrls: string[] = [];
    const handle: BridgePopupHandle = {
      opener: { origin: "https://prod.example.test" },
      get closed() {
        return closed;
      },
      location: {
        replace: (url: string) => {
          replacedUrls.push(url);
        },
      },
      close: () => {
        closed = true;
      },
    };
    return { handle, replacedUrls };
  }

  it("同步帧调用 open('about:blank', '_blank')（严格双参数不传 noopener）并立即置 opener = null", () => {
    const openCalls: unknown[][] = [];
    const { handle } = makeFakePopup();
    const popup = openBlankBridgeTab({
      open: (...args: unknown[]) => {
        openCalls.push(args);
        return handle;
      },
    });
    expect(openCalls).toEqual([["about:blank", "_blank"]]);
    expect(popup).toBe(handle);
    expect(handle.opener).toBeNull();

    expect(openBlankBridgeTab({ open: () => null })).toBeNull();
  });

  it("签票成功时执行 popup.location.replace；popup 为 null 时降级同页 location.assign", () => {
    const assignedUrls: string[] = [];
    const host = { location: { assign: (url: string) => assignedUrls.push(url) } };
    const { handle, replacedUrls } = makeFakePopup();
    const targetUrl = "https://dev.example.test/bridge/login#ticket=nx_sso_1&next=%2Fcybernetics";

    expect(settleBlankBridgeTab(host, handle, { ok: true, redirectUrl: targetUrl })).toBe(
      "popup_replaced",
    );
    expect(replacedUrls).toEqual([targetUrl]);
    expect(assignedUrls).toEqual([]);

    expect(settleBlankBridgeTab(host, null, { ok: true, redirectUrl: targetUrl })).toBe(
      "fallback_assigned",
    );
    expect(assignedUrls).toEqual([targetUrl]);

    const closedPopup = makeFakePopup(true);
    expect(
      settleBlankBridgeTab(host, closedPopup.handle, { ok: true, redirectUrl: targetUrl }),
    ).toBe("noop");
    expect(closedPopup.replacedUrls).toEqual([]);
  });

  it("签票失败时立即调用 popup.close() 关闭空白占位页，绝不留孤儿标签页", () => {
    const host = { location: { assign: () => {} } };
    const { handle } = makeFakePopup();
    expect(handle.closed).toBe(false);
    expect(settleBlankBridgeTab(host, handle, { ok: false })).toBe("popup_closed");
    expect(handle.closed).toBe(true);
    expect(settleBlankBridgeTab(host, handle, { ok: false })).toBe("noop");
    expect(settleBlankBridgeTab(host, null, { ok: false })).toBe("noop");
  });
});

describe("同步人员索引、徽标文案与意见来源节点聚合", () => {
  it("按 userId 索引同步用户、生成标签、聚合来源节点并识别跨面回写", () => {
    const map = indexSyncedUsersById([
      {
        userId: "10000000-0000-4000-8000-000000000001",
        username: "alice",
        sourceNode: "prod-alpha",
        syncedAt: "2026-12-10T10:00:00.000Z",
      },
    ]);
    expect(map.get("10000000-0000-4000-8000-000000000001")?.sourceNode).toBe("prod-alpha");
    expect(formatSyncedSourceLabel("prod-alpha")).toBe("同步自 prod-alpha");
    expect(formatFeedbackSourceLabel("prod-alpha")).toBe("来源 prod-alpha");
    expect(
      collectFeedbackSourceNodes(
        ["prod-beta", "prod-alpha"],
        [{ sourceNode: "prod-gamma" }, { sourceNode: null }, { sourceNode: "prod-alpha" }],
        "local",
      ),
    ).toEqual(["prod-alpha", "prod-beta", "prod-gamma"]);

    expect(feedbackQuery({ ...EMPTY_FILTER, sourceNode: "" })).toEqual({});
    expect(feedbackQuery({ ...EMPTY_FILTER, sourceNode: "prod-alpha" })).toEqual({
      sourceNode: "prod-alpha",
    });
    expect(filterActive({ ...EMPTY_FILTER, sourceNode: "prod-alpha" })).toBe(true);
    expect(feedbackListKey({ ...EMPTY_FILTER, sourceNode: "prod-alpha" })).toEqual([
      "feedback",
      "list",
      "",
      "",
      "",
      "prod-alpha",
    ]);

    const baseItem: MyFeedbackItem = {
      id: "6a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
      projectId: "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
      createdById: "3a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
      type: "bug",
      text: "跨面意见测试",
      status: "done",
      taskId: "",
      mergeCommit: "a".repeat(40),
      likeCount: 0,
      liked: false,
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:05:00.000Z",
      posts: [
        {
          id: "5a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
          kind: "notice",
          createdById: null,
          text: "改动已合入",
          at: "2026-12-10T10:05:00.000Z",
        },
      ],
    };
    expect(hasCrossFaceWriteback(baseItem)).toBe(false);
    expect(
      hasCrossFaceWriteback({
        ...baseItem,
        posts: [
          {
            id: "7a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
            kind: "answer",
            createdById: null,
            text: "已接受进入队列",
            at: "2026-12-10T10:02:00.000Z",
          },
          ...baseItem.posts,
        ],
      }),
    ).toBe(true);
  });
});

describe("explainBridgeFailure", () => {
  it("覆盖跨面换票冲突（保留 requestId）、失效、对端不可达（保留 requestId）与跨面意见托管码", () => {
    const conflict = explainBridgeFailure({
      status: 403,
      code: "bridge_account_conflict",
      message: "conflict",
      requestId: "req-403",
    });
    expect(conflict.title).toContain("冲突");
    expect(conflict.requestId).toBe("req-403");

    const unknownReqConflict = explainBridgeFailure({
      status: 403,
      code: "bridge_account_conflict",
      message: "conflict",
      requestId: "unknown",
    });
    expect(unknownReqConflict.requestId).toBeUndefined();

    const invalid = explainBridgeFailure({
      status: 401,
      code: "bridge_ticket_invalid",
      message: "expired",
      requestId: "req-401",
    });
    expect(invalid.title).toBe("单点登录票据已失效");

    const unreachable = explainBridgeFailure({
      status: 502,
      code: "bridge_peer_unreachable",
      message: "down",
      requestId: "req-502",
    });
    expect(unreachable.title).toBe("连不上研发工作台");
    expect(unreachable.requestId).toBe("req-502");

    const managed = explainBridgeFailure({
      status: 409,
      code: "feedback_managed_on_dev",
      message: "managed",
      requestId: "req-409",
    });
    expect(managed.title).toContain("研发工作台");
  });
});
