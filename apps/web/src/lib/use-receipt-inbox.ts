import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  applyDrainResult,
  createBrowserCursorStore,
  drainReceiptPages,
  emptyColumnState,
  fetchReceiptPage,
  markColumnAllRead,
  maxSeqOf,
  RECEIPTS_POLL_MS,
  type ColumnState,
  type CursorStore,
  type FetchReceiptPage,
  type ReceiptAudience,
} from "./receipt-inbox.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";

/**
 * 全应用一份的回执收件箱存储与轮询（设计 13「回执收件箱」，规格 A-84 到 A-89，2026-12-06 T-0098）。
 * 侧栏徽章和回执页共用同一份状态（useSyncExternalStore）：登录挂载侧栏后启动 30 秒轮询，
 * 标签页隐藏时不轮询、回到前台立刻重取；切换账号或全部订阅者卸载时清零，
 * 下次按账号编号重读各自的本地游标并立刻拉一轮。
 */

export interface ReceiptInboxSnapshot {
  userId: string;
  user: ColumnState;
  platform: ColumnState;
  /** 某次轮询拿到 401 时置真，由挂着的组件经 consumeAuthExpired 一次性消费后送回登录页。 */
  authExpired: boolean;
}

export interface ReceiptInboxStoreDeps {
  cursorStore?: CursorStore;
  fetchPage?: FetchReceiptPage;
  pollMs?: number;
  isVisible?: () => boolean;
}

function emptySnapshot(): ReceiptInboxSnapshot {
  return {
    userId: "",
    user: emptyColumnState(),
    platform: emptyColumnState(),
    authExpired: false,
  };
}

export class ReceiptInboxStore {
  private readonly cursorStore: CursorStore;
  private readonly fetchPage: FetchReceiptPage;
  private readonly pollMs: number;
  private readonly checkVisible: () => boolean;
  private readonly listeners = new Set<() => void>();
  private snapshot: ReceiptInboxSnapshot = emptySnapshot();
  private timer: ReturnType<typeof setInterval> | null = null;
  private visibilityBound = false;
  private inFlight = false;
  private generation = 0;

  constructor(deps: ReceiptInboxStoreDeps = {}) {
    this.cursorStore = deps.cursorStore ?? createBrowserCursorStore();
    this.fetchPage = deps.fetchPage ?? fetchReceiptPage;
    this.pollMs = deps.pollMs ?? RECEIPTS_POLL_MS;
    this.checkVisible =
      deps.isVisible ??
      (() => typeof document === "undefined" || document.visibilityState !== "hidden");
  }

  getSnapshot = (): ReceiptInboxSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.syncRuntime();
    return () => {
      this.listeners.delete(listener);
      // 2026-12-06 审查回归：全部订阅者卸载（SPA 退出或跳去登录页）时清零内存态，
      // 避免同一账号 SPA 重新登录后跳过重读 localStorage 游标与立即轮询。
      if (this.listeners.size === 0) {
        this.resetState();
      }
      this.syncRuntime();
    };
  };

  /** 绑定当前登录人：换了账号、退出或清除残留失效标记时重置两栏状态、递增代际号以丢弃在途旧响应。 */
  bindUser(userId: string): void {
    if (this.snapshot.userId === userId && !this.snapshot.authExpired) return;
    this.generation += 1;
    this.inFlight = false;
    this.snapshot = {
      userId,
      user: emptyColumnState(),
      platform: emptyColumnState(),
      authExpired: false,
    };
    this.emit();
    this.syncRuntime();
  }

  /**
   * 一次性消费 401 会话失效标记（2026-12-06 审查回归）：
   * 仅首次调用返回 true，同时清零 authExpired、userId 与两栏状态并停掉轮询，
   * 避免同一渲染里多处订阅者重复跳转，也避免 SPA 重新登录后再次触发踢回登录页。
   */
  consumeAuthExpired(): boolean {
    if (!this.snapshot.authExpired) return false;
    this.resetState();
    this.syncRuntime();
    this.emit();
    return true;
  }

  /** 立即拉一轮两栏（只增不重复，正在拉或已标记会话过期时跳过）。 */
  async pollNow(): Promise<void> {
    const userId = this.snapshot.userId;
    if (userId === "" || this.inFlight || this.snapshot.authExpired) return;
    const gen = this.generation;
    this.inFlight = true;
    try {
      const startUser = this.snapshot.user.loaded ? maxSeqOf(this.snapshot.user.items) : 0;
      const startPlatform = this.snapshot.platform.loaded
        ? maxSeqOf(this.snapshot.platform.items)
        : 0;
      const [userResult, platformResult] = await Promise.all([
        drainReceiptPages(this.fetchPage, "user", startUser),
        drainReceiptPages(this.fetchPage, "platform", startPlatform),
      ]);
      if (gen !== this.generation || this.snapshot.userId !== userId) return;
      const authExpired =
        (!userResult.ok && userResult.authRequired) ||
        (!platformResult.ok && platformResult.authRequired);
      const nextUser = applyDrainResult(
        this.snapshot.user,
        userResult,
        this.cursorStore,
        userId,
        "user",
      );
      const nextPlatform = applyDrainResult(
        this.snapshot.platform,
        platformResult,
        this.cursorStore,
        userId,
        "platform",
      );
      this.snapshot = {
        userId,
        user: nextUser,
        platform: nextPlatform,
        authExpired,
      };
      if (authExpired) this.syncRuntime();
      this.emit();
    } finally {
      if (gen === this.generation) this.inFlight = false;
    }
  }

  /** 拨动单栏本地游标：纯本地操作，零网络请求，不动另一栏（规格 A-86）。 */
  markAllRead(audience: ReceiptAudience): void {
    const userId = this.snapshot.userId;
    if (userId === "") return;
    if (audience === "user") {
      const next = markColumnAllRead(this.snapshot.user, this.cursorStore, userId, "user");
      if (next === this.snapshot.user) return;
      this.snapshot = { ...this.snapshot, user: next };
    } else {
      const next = markColumnAllRead(this.snapshot.platform, this.cursorStore, userId, "platform");
      if (next === this.snapshot.platform) return;
      this.snapshot = { ...this.snapshot, platform: next };
    }
    this.emit();
  }

  private resetState(): void {
    this.generation += 1;
    this.inFlight = false;
    this.snapshot = emptySnapshot();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private isVisible(): boolean {
    return this.checkVisible();
  }

  private onVisibilityChange = (): void => {
    if (this.listeners.size === 0 || this.snapshot.userId === "" || this.snapshot.authExpired) {
      return;
    }
    if (this.isVisible()) {
      this.startTimer();
      void this.pollNow();
    } else {
      this.stopTimer();
    }
  };

  private startTimer(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      if (this.isVisible()) void this.pollNow();
    }, this.pollMs);
  }

  private stopTimer(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private syncRuntime(): void {
    const active =
      this.listeners.size > 0 && this.snapshot.userId !== "" && !this.snapshot.authExpired;
    if (active) {
      if (!this.visibilityBound && typeof document !== "undefined") {
        document.addEventListener("visibilitychange", this.onVisibilityChange);
        this.visibilityBound = true;
      }
      if (this.isVisible()) {
        this.startTimer();
        if (!this.snapshot.user.loaded && !this.snapshot.platform.loaded && !this.inFlight) {
          void this.pollNow();
        }
      }
    } else {
      this.stopTimer();
      if (this.visibilityBound && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", this.onVisibilityChange);
        this.visibilityBound = false;
      }
    }
  }
}

const inboxStore = new ReceiptInboxStore();

/**
 * 订阅全应用回执收件箱。任何组件（侧栏徽章、回执页）拿到同一份快照；
 * 401 会话过期时先消费标记再走平台统一的 useExpireSession 送回登录页。
 */
export function useReceiptInbox() {
  const me = useCurrentUser();
  const expire = useExpireSession();
  const userId = me.data?.id ?? "";
  const snapshot = useSyncExternalStore(inboxStore.subscribe, inboxStore.getSnapshot);

  useEffect(() => {
    inboxStore.bindUser(userId);
  }, [userId]);

  useEffect(() => {
    if (snapshot.authExpired && userId !== "" && inboxStore.consumeAuthExpired()) {
      expire();
    }
  }, [snapshot.authExpired, userId, expire]);

  const markAllRead = useCallback((audience: ReceiptAudience): void => {
    inboxStore.markAllRead(audience);
  }, []);

  const refresh = useCallback((): void => {
    void inboxStore.pollNow();
  }, []);

  return {
    user: snapshot.user,
    platform: snapshot.platform,
    markAllRead,
    refresh,
  };
}
