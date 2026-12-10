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
  parseBridgeLoginHash,
  sanitizeBridgeTarget,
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
  it("合法站内路径原样保留，缺失、外域、协议相对或自环路径统一回退 /dev", () => {
    expect(sanitizeBridgeTarget(undefined)).toBe(BRIDGE_DEFAULT_TARGET);
    expect(sanitizeBridgeTarget("")).toBe("/dev");
    expect(sanitizeBridgeTarget("/dev")).toBe("/dev");
    expect(sanitizeBridgeTarget("/projects?tab=all")).toBe("/projects?tab=all");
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
    expect(parseBridgeLoginHash(`#ticket=${rawTicket}&next=%2Fprojects`)).toEqual({
      ticket: rawTicket,
      nextPath: "/projects",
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

describe("同步人员索引、徽标文案与意见来源节点聚合", () => {
  it("按 userId 索引同步用户并生成来源标签", () => {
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
  });

  it("汇总对端节点、列表已有来源与当前选中节点，排除 local 保留字并去重排序", () => {
    expect(
      collectFeedbackSourceNodes(
        ["prod-beta", "prod-alpha"],
        [{ sourceNode: "prod-gamma" }, { sourceNode: null }, { sourceNode: "prod-alpha" }],
        "local",
      ),
    ).toEqual(["prod-alpha", "prod-beta", "prod-gamma"]);
  });

  it("意见池查询串与缓存键支持按 sourceNode（本机 local / 指定生产节点）筛选", () => {
    expect(feedbackQuery({ ...EMPTY_FILTER, sourceNode: "" })).toEqual({});
    expect(feedbackQuery({ ...EMPTY_FILTER, sourceNode: "local" })).toEqual({
      sourceNode: "local",
    });
    expect(feedbackQuery({ ...EMPTY_FILTER, sourceNode: "prod-alpha" })).toEqual({
      sourceNode: "prod-alpha",
    });
    expect(filterActive({ ...EMPTY_FILTER, sourceNode: "" })).toBe(false);
    expect(filterActive({ ...EMPTY_FILTER, sourceNode: "prod-alpha" })).toBe(true);
    expect(feedbackListKey({ ...EMPTY_FILTER, sourceNode: "" })).toEqual([
      "feedback",
      "list",
      "",
      "",
      "",
    ]);
    expect(feedbackListKey({ ...EMPTY_FILTER, sourceNode: "prod-alpha" })).toEqual([
      "feedback",
      "list",
      "",
      "",
      "",
      "prod-alpha",
    ]);
  });

  it("识别我的意见中来自研发工作台跨面回写的公开答复记录", () => {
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
  it("覆盖跨面换票冲突、失效、对端不可达（保留 requestId）与跨面意见托管码", () => {
    const conflict = explainBridgeFailure({
      status: 403,
      code: "bridge_account_conflict",
      message: "conflict",
      requestId: "req-403",
    });
    expect(conflict.title).toContain("冲突");
    expect(conflict.requestId).toBeUndefined();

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
