import { describe, expect, it } from "vitest";
import type { Outcome } from "./api.ts";
import {
  applyDrainResult,
  cursorKey,
  drainReceiptPages,
  emptyColumnState,
  formatColumnUnread,
  markColumnAllRead,
  mergeReceipts,
  readCursor,
  receiptProjectInfo,
  receiptSandboxLabel,
  receiptStatusInfo,
  totalBadgeLabel,
  unreadCountOf,
  writeCursor,
  type CursorStore,
  type Receipt,
  type ReceiptPage,
} from "./receipt-inbox.ts";

function memoryStore(initial: Record<string, string> = {}): CursorStore {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => {
      map.set(key, value);
    },
  };
}

function makeReceipt(seq: number, overrides: Partial<Receipt> = {}): Receipt {
  return {
    seq,
    sessionId: "00000000-0000-0000-0000-000000000010",
    projectId: "00000000-0000-0000-0000-000000000001",
    sandboxId: null,
    audience: "user",
    status: "done",
    report: `回执 ${String(seq)}`,
    asks: [],
    emits: [],
    text: null,
    at: "2026-12-06T10:00:00.000Z",
    ...overrides,
  };
}

describe("receipt-inbox pure helpers", () => {
  it("cursorKey isolates by userId and audience (A-85)", () => {
    expect(cursorKey("u-1", "user")).toBe("nexus.receipts.read.u-1.user");
    expect(cursorKey("u-1", "platform")).toBe("nexus.receipts.read.u-1.platform");
    expect(cursorKey("u-2", "user")).toBe("nexus.receipts.read.u-2.user");
  });

  it("readCursor and writeCursor isolate audiences and ignore invalid values", () => {
    const store = memoryStore({
      "nexus.receipts.read.u-1.user": "bad",
    });
    expect(readCursor(store, "u-1", "user")).toBeNull();
    writeCursor(store, "u-1", "user", 42);
    expect(readCursor(store, "u-1", "user")).toBe(42);
    expect(readCursor(store, "u-1", "platform")).toBeNull();
  });

  it("mergeReceipts deduplicates by seq and sorts ascending", () => {
    const merged = mergeReceipts(
      [makeReceipt(3), makeReceipt(1)],
      [makeReceipt(2), makeReceipt(3, { report: "dup" })],
    );
    expect(merged.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(merged[2]?.report).toBe("回执 3");
  });

  it("drainReceiptPages paginates until hasMore is false", async () => {
    const seenAfter: number[] = [];
    const fetchPage = async (
      _audience: "user" | "platform",
      after: number,
    ): Promise<Outcome<ReceiptPage>> => {
      seenAfter.push(after);
      if (after === 0) {
        return {
          ok: true,
          data: { receipts: [makeReceipt(1), makeReceipt(2)], nextAfter: 2, hasMore: true },
        };
      }
      return {
        ok: true,
        data: { receipts: [makeReceipt(3)], nextAfter: 3, hasMore: false },
      };
    };

    const result = await drainReceiptPages(fetchPage, "user", 0);
    expect(seenAfter).toEqual([0, 2]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.receipts.map((r) => r.seq)).toEqual([1, 2, 3]);
      expect(result.hasMore).toBe(false);
      expect(result.hitPageLimit).toBe(false);
    }
  });

  it("drainReceiptPages stops at five pages and reports 1000+ when unread reaches cap (A-84)", async () => {
    let calls = 0;
    const fetchPage = async (
      _audience: "user" | "platform",
      after: number,
    ): Promise<Outcome<ReceiptPage>> => {
      calls += 1;
      const receipts = Array.from({ length: 200 }, (_, i) => makeReceipt(after + i + 1));
      return {
        ok: true,
        data: { receipts, nextAfter: after + 200, hasMore: true },
      };
    };

    const store = memoryStore({ "nexus.receipts.read.u-1.user": "0" });
    const drained = await drainReceiptPages(fetchPage, "user", 0);
    expect(calls).toBe(5);
    expect(drained.ok).toBe(true);
    if (!drained.ok) return;
    expect(drained.hasMore).toBe(true);
    expect(drained.hitPageLimit).toBe(true);

    const userCol = applyDrainResult(emptyColumnState(), drained, store, "u-1", "user");
    const platCol = { ...emptyColumnState(), loaded: true };
    expect(unreadCountOf(userCol)).toBe(1000);
    expect(formatColumnUnread(userCol)).toBe("1000+");
    expect(totalBadgeLabel(userCol, platCol)).toBe("1000+");

    // hasMore 为真时全部已读不拨游标（A-86）。
    const unchanged = markColumnAllRead(userCol, store, "u-1", "user");
    expect(unchanged.cursor).toBe(0);
    expect(readCursor(store, "u-1", "user")).toBe(0);
  });

  it("first load without stored cursor starts from latest seq; stored cursor preserves unread count", () => {
    const store = memoryStore();
    const first = applyDrainResult(
      emptyColumnState(),
      {
        ok: true,
        receipts: [makeReceipt(1), makeReceipt(2), makeReceipt(3)],
        nextAfter: 3,
        hasMore: false,
        hitPageLimit: false,
      },
      store,
      "u-1",
      "user",
    );
    expect(first.cursor).toBe(3);
    expect(unreadCountOf(first)).toBe(0);
    expect(first.items).toHaveLength(3);
    expect(readCursor(store, "u-1", "user")).toBe(3);

    // 之后新来一条 seq=4，未读变 1。
    const polled = applyDrainResult(
      first,
      {
        ok: true,
        receipts: [makeReceipt(4)],
        nextAfter: 4,
        hasMore: false,
        hitPageLimit: false,
      },
      store,
      "u-1",
      "user",
    );
    expect(unreadCountOf(polled)).toBe(1);

    // 刷新页面重新加载：本地存储里的游标仍是 3，未读保持 1。
    const reloaded = applyDrainResult(
      emptyColumnState(),
      {
        ok: true,
        receipts: [makeReceipt(1), makeReceipt(2), makeReceipt(3), makeReceipt(4)],
        nextAfter: 4,
        hasMore: false,
        hitPageLimit: false,
      },
      store,
      "u-1",
      "user",
    );
    expect(reloaded.cursor).toBe(3);
    expect(unreadCountOf(reloaded)).toBe(1);
  });

  it("markColumnAllRead only moves its own audience cursor and leaves the other intact (A-86)", () => {
    const store = memoryStore({
      "nexus.receipts.read.u-1.user": "0",
      "nexus.receipts.read.u-1.platform": "0",
    });
    const userCol = applyDrainResult(
      emptyColumnState(),
      {
        ok: true,
        receipts: [makeReceipt(1), makeReceipt(2)],
        nextAfter: 2,
        hasMore: false,
        hitPageLimit: false,
      },
      store,
      "u-1",
      "user",
    );
    const platCol = applyDrainResult(
      emptyColumnState(),
      {
        ok: true,
        receipts: [makeReceipt(10, { audience: "platform" })],
        nextAfter: 10,
        hasMore: false,
        hitPageLimit: false,
      },
      store,
      "u-1",
      "platform",
    );
    expect(totalBadgeLabel(userCol, platCol)).toBe("3");

    const clearedUser = markColumnAllRead(userCol, store, "u-1", "user");
    expect(unreadCountOf(clearedUser)).toBe(0);
    expect(readCursor(store, "u-1", "user")).toBe(2);
    expect(readCursor(store, "u-1", "platform")).toBe(0);
    expect(totalBadgeLabel(clearedUser, platCol)).toBe("1");
  });

  it("failure preserves already loaded rows and hides badge when initial load fails (A-87)", () => {
    const store = memoryStore({ "nexus.receipts.read.u-1.user": "0" });
    const failedInitial = applyDrainResult(
      emptyColumnState(),
      {
        ok: false,
        authRequired: false,
        explanation: { title: "服务暂时不可用", detail: "请稍后再试" },
      },
      store,
      "u-1",
      "user",
    );
    expect(failedInitial.loaded).toBe(false);
    expect(totalBadgeLabel(failedInitial, { ...emptyColumnState(), loaded: true })).toBeNull();

    const loaded = applyDrainResult(
      emptyColumnState(),
      {
        ok: true,
        receipts: [makeReceipt(1)],
        nextAfter: 1,
        hasMore: false,
        hitPageLimit: false,
      },
      store,
      "u-1",
      "user",
    );
    const failedLater = applyDrainResult(
      loaded,
      {
        ok: false,
        authRequired: false,
        explanation: { title: "服务暂时不可用", detail: "请稍后再试" },
      },
      store,
      "u-1",
      "user",
    );
    expect(failedLater.items).toHaveLength(1);
    expect(failedLater.failure?.title).toBe("服务暂时不可用");
  });

  it("row helpers format status, deleted projects (A-83), and sandbox names (design-13 #8)", () => {
    expect(receiptStatusInfo("done")).toEqual({ tone: "ok", label: "完成" });
    expect(receiptStatusInfo("blocked")).toEqual({ tone: "warn", label: "受阻" });
    expect(receiptStatusInfo("failed")).toEqual({ tone: "fail", label: "失败" });

    expect(receiptProjectInfo("p-missing", [])).toEqual({ label: "工程已删除", deleted: true });
    expect(
      receiptProjectInfo("p-1", [
        {
          id: "p-1",
          slug: "certm",
          displayName: "证书管理",
          avatar: "",
          createdById: "u-1",
          createdAt: "2026-12-06T00:00:00.000Z",
          updatedAt: "2026-12-06T00:00:00.000Z",
        },
      ]),
    ).toEqual({ label: "证书管理", deleted: false });

    expect(receiptSandboxLabel({ sandboxId: null, sessionId: "s-1" }, [])).toBeNull();
    expect(receiptSandboxLabel({ sandboxId: "sb-1", sessionId: "s-1" }, [])).toBe("沙盒已废弃");
    expect(
      receiptSandboxLabel({ sandboxId: "sb-1", sessionId: "s-1" }, [
        {
          id: "s-1",
          projectId: "p-1",
          kind: "sandbox",
          name: "fix-bug",
          assistant: "fake",
          sandboxId: "sb-1",
          status: "stopped",
          working: false,
          createdById: "u-1",
          createdAt: "2026-12-06T00:00:00.000Z",
          lastActivityAt: "2026-12-06T00:00:00.000Z",
          lastSeq: 1,
          lastExit: null,
          archivedAt: "",
        },
      ]),
    ).toBe("fix-bug");
  });
});
