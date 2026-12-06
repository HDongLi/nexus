import { afterEach, describe, expect, it, vi } from "vitest";
import type { Outcome } from "./api.ts";
import {
  unreadCountOf,
  writeCursor,
  type CursorStore,
  type FetchReceiptPage,
  type Receipt,
  type ReceiptAudience,
  type ReceiptPage,
} from "./receipt-inbox.ts";
import { ReceiptInboxStore } from "./use-receipt-inbox.ts";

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

function authExpiredOutcome(): Outcome<ReceiptPage> {
  return {
    ok: false,
    failure: {
      code: "auth_required",
      message: "请先登录",
      requestId: "req-401",
      status: 401,
    },
    details: {},
  };
}

function okPage(receipts: Receipt[], hasMore = false): Outcome<ReceiptPage> {
  const nextAfter = receipts.reduce((max, item) => Math.max(max, item.seq), 0);
  return {
    ok: true,
    data: { receipts, nextAfter, hasMore },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("ReceiptInboxStore lifecycle & 401 recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("401 -> consumeAuthExpired -> SPA re-login as same user does not re-trigger authExpired", async () => {
    const cursorStore = memoryStore({
      "nexus.receipts.read.u-1.user": "0",
      "nexus.receipts.read.u-1.platform": "0",
    });
    let mode: "401" | "ok" = "401";
    const calls: Array<{ audience: ReceiptAudience; after: number }> = [];
    const fetchPage: FetchReceiptPage = async (audience, after) => {
      calls.push({ audience, after });
      if (mode === "401") return authExpiredOutcome();
      return audience === "user"
        ? okPage([makeReceipt(1), makeReceipt(2)])
        : okPage([makeReceipt(10, { audience: "platform" })]);
    };

    const store = new ReceiptInboxStore({ cursorStore, fetchPage });
    const unsubNav = store.subscribe(() => {});
    const unsubPage = store.subscribe(() => {});
    try {
      store.bindUser("u-1");
      await flushMicrotasks();

      expect(store.getSnapshot().authExpired).toBe(true);
      expect(store.getSnapshot().userId).toBe("u-1");

      // 首次消费返回 true 并立即重置，第二个挂载组件再调返回 false，不会重复触发 expire()。
      expect(store.consumeAuthExpired()).toBe(true);
      expect(store.consumeAuthExpired()).toBe(false);
      expect(store.getSnapshot().authExpired).toBe(false);
      expect(store.getSnapshot().userId).toBe("");
      expect(store.getSnapshot().user.loaded).toBe(false);
      expect(store.getSnapshot().platform.loaded).toBe(false);

      // SPA 跳去 /login：全部订阅者卸载。
      unsubNav();
      unsubPage();

      // 同一账号 u-1 通过 SPA 重新登录并重新挂载侧栏，必须恢复拉取且不再触发 authExpired。
      mode = "ok";
      const callsBeforeRelogin = calls.length;
      const unsubAfter = store.subscribe(() => {});
      try {
        store.bindUser("u-1");
        await flushMicrotasks();

        expect(calls.length).toBeGreaterThan(callsBeforeRelogin);
        const snap = store.getSnapshot();
        expect(snap.authExpired).toBe(false);
        expect(snap.userId).toBe("u-1");
        expect(snap.user.loaded).toBe(true);
        expect(snap.user.items.map((item) => item.seq)).toEqual([1, 2]);
        expect(unreadCountOf(snap.user)).toBe(2);
        expect(snap.platform.items.map((item) => item.seq)).toEqual([10]);
      } finally {
        unsubAfter();
      }
    } finally {
      unsubNav();
      unsubPage();
    }
  });

  it("401 -> bindUser(otherUser) clears authExpired and loads the other user cleanly", async () => {
    const cursorStore = memoryStore({
      "nexus.receipts.read.u-2.user": "5",
      "nexus.receipts.read.u-2.platform": "0",
    });
    let mode: "401" | "ok" = "401";
    const fetchPage: FetchReceiptPage = async (audience) => {
      if (mode === "401") return authExpiredOutcome();
      return audience === "user" ? okPage([makeReceipt(5), makeReceipt(6)]) : okPage([]);
    };

    const store = new ReceiptInboxStore({ cursorStore, fetchPage });
    const unsub = store.subscribe(() => {});
    try {
      store.bindUser("u-1");
      await flushMicrotasks();
      expect(store.getSnapshot().authExpired).toBe(true);

      // 即便未先调 consumeAuthExpired，切换到另一个账号也会清除 authExpired 并按新账号重拉。
      mode = "ok";
      store.bindUser("u-2");
      expect(store.getSnapshot().authExpired).toBe(false);
      expect(store.getSnapshot().userId).toBe("u-2");

      await flushMicrotasks();
      const snap = store.getSnapshot();
      expect(snap.authExpired).toBe(false);
      expect(snap.user.loaded).toBe(true);
      expect(snap.user.cursor).toBe(5);
      expect(unreadCountOf(snap.user)).toBe(1);
    } finally {
      unsub();
    }
  });

  it("401 -> bindUser(sameUser) without consumeAuthExpired also clears authExpired", async () => {
    const cursorStore = memoryStore({ "nexus.receipts.read.u-1.user": "0" });
    let mode: "401" | "ok" = "401";
    const fetchPage: FetchReceiptPage = async (audience) => {
      if (mode === "401") return authExpiredOutcome();
      return audience === "user" ? okPage([makeReceipt(1)]) : okPage([]);
    };

    const store = new ReceiptInboxStore({ cursorStore, fetchPage });
    const unsub = store.subscribe(() => {});
    try {
      store.bindUser("u-1");
      await flushMicrotasks();
      expect(store.getSnapshot().authExpired).toBe(true);

      mode = "ok";
      store.bindUser("u-1");
      expect(store.getSnapshot().authExpired).toBe(false);
      await flushMicrotasks();
      expect(store.getSnapshot().user.items.map((item) => item.seq)).toEqual([1]);
    } finally {
      unsub();
    }
  });

  it("unmount to zero listeners resets in-memory state so same-user remount re-reads cursor & polls", async () => {
    const cursorStore = memoryStore({
      "nexus.receipts.read.u-1.user": "0",
      "nexus.receipts.read.u-1.platform": "0",
    });
    let batch: Receipt[] = [makeReceipt(1), makeReceipt(2)];
    let fetchCount = 0;
    const fetchPage: FetchReceiptPage = async (audience) => {
      fetchCount += 1;
      return audience === "user" ? okPage(batch) : okPage([]);
    };

    const store = new ReceiptInboxStore({ cursorStore, fetchPage });
    const unsub1 = store.subscribe(() => {});
    const unsub2 = store.subscribe(() => {});
    try {
      store.bindUser("u-1");
      await flushMicrotasks();
      expect(store.getSnapshot().user.cursor).toBe(0);
      expect(unreadCountOf(store.getSnapshot().user)).toBe(2);

      // 仅卸载一个订阅者（例如离开回执页但侧栏仍在）：不重置缓存态。
      unsub2();
      expect(store.getSnapshot().userId).toBe("u-1");
      expect(store.getSnapshot().user.loaded).toBe(true);

      // 最后一个订阅者卸载（SPA 退出到登录页）：重置内存态。
      unsub1();
      expect(store.getSnapshot().userId).toBe("");
      expect(store.getSnapshot().user.loaded).toBe(false);
      expect(store.getSnapshot().user.items).toEqual([]);

      // 退出期间本地游标变动且服务端新到 seq=3。
      writeCursor(cursorStore, "u-1", "user", 2);
      batch = [makeReceipt(1), makeReceipt(2), makeReceipt(3)];
      const beforeRemount = fetchCount;

      // 同一账号 SPA 重新登录并挂载：立即重读游标 2 并触发轮询，不干等 30 秒。
      const unsubRemount = store.subscribe(() => {});
      try {
        store.bindUser("u-1");
        await flushMicrotasks();

        expect(fetchCount).toBeGreaterThan(beforeRemount);
        const snap = store.getSnapshot();
        expect(snap.userId).toBe("u-1");
        expect(snap.user.cursor).toBe(2);
        expect(snap.user.items.map((item) => item.seq)).toEqual([1, 2, 3]);
        expect(unreadCountOf(snap.user)).toBe(1);
      } finally {
        unsubRemount();
      }
    } finally {
      unsub1();
      unsub2();
    }
  });

  it("discards in-flight 401 response after all subscribers unmount", async () => {
    const cursorStore = memoryStore();
    const pending: Array<(outcome: Outcome<ReceiptPage>) => void> = [];
    const fetchPage: FetchReceiptPage = () =>
      new Promise<Outcome<ReceiptPage>>((resolve) => {
        pending.push(resolve);
      });

    const store = new ReceiptInboxStore({ cursorStore, fetchPage });
    const unsub = store.subscribe(() => {});
    store.bindUser("u-1");
    expect(pending).toHaveLength(2);

    // 在途请求未返回时所有订阅者卸载（例如别的接口先触发了跳登录页）。
    unsub();
    for (const resolve of pending) resolve(authExpiredOutcome());
    await flushMicrotasks();

    expect(store.getSnapshot().authExpired).toBe(false);
    expect(store.getSnapshot().userId).toBe("");
  });

  it("stops periodic polling once authExpired is raised until consumed or rebound", async () => {
    vi.useFakeTimers();
    const cursorStore = memoryStore();
    let calls = 0;
    const fetchPage: FetchReceiptPage = async () => {
      calls += 1;
      return authExpiredOutcome();
    };

    const store = new ReceiptInboxStore({ cursorStore, fetchPage, pollMs: 1_000 });
    const unsub = store.subscribe(() => {});
    try {
      store.bindUser("u-1");
      await flushMicrotasks();
      expect(store.getSnapshot().authExpired).toBe(true);
      const callsAfter401 = calls;

      // 已经过期时定时器和手动 pollNow 都不应继续发请求打 401。
      vi.advanceTimersByTime(5_000);
      await store.pollNow();
      await flushMicrotasks();
      expect(calls).toBe(callsAfter401);
    } finally {
      unsub();
    }
  });
});
