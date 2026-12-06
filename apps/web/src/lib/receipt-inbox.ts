import type { paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import { api, callApi, type Outcome } from "./api.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import { displayNameOf, type Project } from "./projects.ts";
import type { Session } from "./sessions.ts";

/**
 * 回执收件箱的纯逻辑与读接口包装（设计 13「回执收件箱」，规格 A-80 到 A-90，2026-12-06 T-0098）。
 * 规格 A-80：本文件只调回执读接口（GET /api/v1/receipts）且经生成的客户端，不加路由、不写服务端已读状态。
 * 纯函数全部留在这里，表驱动单元测试见 receipt-inbox.test.ts；全应用轮询存储见 use-receipt-inbox.ts。
 */

type ReceiptsOk = NonNullable<
  paths["/api/v1/receipts"]["get"]["responses"][200]
>["content"]["application/json"];

export type ReceiptPage = NonNullable<ReceiptsOk>;
export type Receipt = ReceiptPage["receipts"][number];
export type ReceiptAudience = Receipt["audience"];
export type ReceiptStatus = Receipt["status"];
export type ReceiptAsk = Receipt["asks"][number];
export type ReceiptEmit = Receipt["emits"][number];

/** 全应用轮询间隔：30 秒一轮（规格 A-88，设计 13 初值）。 */
export const RECEIPTS_POLL_MS = 30_000;

/** 一次加载或一拍轮询至多翻五页（每页 200 条，封顶 1000 条，规格 A-84）。 */
export const MAX_RECEIPT_PAGES = 5;

/** 未读数触顶显示的阈值（规格 A-84：撞上五页上限且未读到 1000 显示「1000+」）。 */
export const UNREAD_CAP = 1000;

/** 游标存储抽象：默认走浏览器 localStorage，不可用时退到进程内存（设计 13「游标存哪」）。 */
export interface CursorStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

/** 已读游标键的拼法（规格 A-85）：按账号编号加受众隔离。 */
export function cursorKey(userId: string, audience: ReceiptAudience): string {
  return `nexus.receipts.read.${userId}.${audience}`;
}

/** 创建浏览器端游标存储：localStorage 抛异常（被禁、满额）时退到本次登录有效的内存表。 */
export function createBrowserCursorStore(): CursorStore {
  const fallback = new Map<string, string>();
  return {
    get(key: string): string | null {
      try {
        if (typeof window !== "undefined" && window.localStorage !== undefined) {
          const value = window.localStorage.getItem(key);
          if (value !== null) return value;
        }
      } catch {
        // 退回进程内存。
      }
      return fallback.get(key) ?? null;
    },
    set(key: string, value: string): void {
      fallback.set(key, value);
      try {
        if (typeof window !== "undefined" && window.localStorage !== undefined) {
          window.localStorage.setItem(key, value);
        }
      } catch {
        // 写入失败时如实留在进程内存，不抛错也不冒充持久化。
      }
    },
  };
}

/** 读出该账号该受众的已读游标；没存过或内容非法回 null。 */
export function readCursor(
  store: CursorStore,
  userId: string,
  audience: ReceiptAudience,
): number | null {
  const raw = store.get(cursorKey(userId, audience));
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** 把已读游标写进本地存储，只写这一栏对应的键，不动另一栏（规格 A-85、A-86）。 */
export function writeCursor(
  store: CursorStore,
  userId: string,
  audience: ReceiptAudience,
  seq: number,
): void {
  const safe = Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;
  store.set(cursorKey(userId, audience), String(safe));
}

/** 一栏的维护状态：已加载的回执（按 seq 升序）、本地游标、是否还有未加载完的、最近一次失败。 */
export interface ColumnState {
  loaded: boolean;
  items: readonly Receipt[];
  cursor: number;
  hasMore: boolean;
  hitPageLimit: boolean;
  failure: Explanation | null;
}

export function emptyColumnState(): ColumnState {
  return {
    loaded: false,
    items: [],
    cursor: 0,
    hasMore: false,
    hitPageLimit: false,
    failure: null,
  };
}

/** 按序号去重并升序排（新的在末尾）。同一序号保留先到的那一份（一份回执不可变）。 */
export function mergeReceipts(
  existing: readonly Receipt[],
  incoming: readonly Receipt[],
): Receipt[] {
  const bySeq = new Map<number, Receipt>();
  for (const item of existing) bySeq.set(item.seq, item);
  for (const item of incoming) if (!bySeq.has(item.seq)) bySeq.set(item.seq, item);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** 清单里最大的序号；空清单回 0。 */
export function maxSeqOf(items: readonly Receipt[]): number {
  let max = 0;
  for (const item of items) if (item.seq > max) max = item.seq;
  return max;
}

export type FetchReceiptPage = (
  audience: ReceiptAudience,
  after: number,
) => Promise<Outcome<ReceiptPage>>;

/** 唯一的回执读接口调用（规格 A-80）：经生成的客户端，只传 audience 与 after。 */
export const fetchReceiptPage: FetchReceiptPage = (audience, after) =>
  callApi(() =>
    api.GET("/api/v1/receipts", {
      params: { query: { audience, after } },
    }),
  );

export type DrainResult =
  | {
      ok: true;
      receipts: Receipt[];
      nextAfter: number;
      hasMore: boolean;
      hitPageLimit: boolean;
    }
  | {
      ok: false;
      authRequired: boolean;
      explanation: Explanation;
    };

/**
 * 从 startAfter 起向后翻页，hasMore 为真就继续翻，至多翻 maxPages 页（缺省 5 页，规格 A-84）。
 * 任一页失败立刻停止并报告失败（401 单独标出 authRequired 交给会话失效处理）。
 */
export async function drainReceiptPages(
  fetchPage: FetchReceiptPage,
  audience: ReceiptAudience,
  startAfter: number,
  maxPages: number = MAX_RECEIPT_PAGES,
): Promise<DrainResult> {
  const collected: Receipt[] = [];
  let after = startAfter;
  let hasMore = false;
  let pages = 0;

  while (pages < maxPages) {
    pages += 1;
    const outcome = await fetchPage(audience, after);
    if (!outcome.ok) {
      return {
        ok: false,
        authRequired: outcome.failure.code === "auth_required",
        explanation: explainFailure(outcome.failure, outcome.details),
      };
    }
    const page = outcome.data;
    for (const item of page.receipts) collected.push(item);
    hasMore = page.hasMore;
    const progressed = page.nextAfter > after;
    after = Math.max(after, page.nextAfter);
    if (!hasMore || !progressed) break;
  }

  return {
    ok: true,
    receipts: collected,
    nextAfter: after,
    hasMore,
    hitPageLimit: pages >= maxPages && hasMore,
  };
}

/**
 * 把一轮翻页结果并进一栏的状态（设计 13「未读数怎么数」、A-84、A-87）：
 * - 失败时不清已经显示的行，只在栏头下常显 failure；
 * - 首次加载且本地还没有游标时，以这一轮拿到的最新序号作起点并落盘（清单里历史仍翻得到）；
 * - 后续轮询只追加新行，不动已有游标。
 */
export function applyDrainResult(
  current: ColumnState,
  result: DrainResult,
  store: CursorStore,
  userId: string,
  audience: ReceiptAudience,
): ColumnState {
  if (!result.ok) {
    return { ...current, failure: result.explanation };
  }
  const items = mergeReceipts(current.items, result.receipts);
  let cursor = current.cursor;
  if (!current.loaded) {
    const stored = readCursor(store, userId, audience);
    if (stored === null) {
      cursor = maxSeqOf(items);
      writeCursor(store, userId, audience, cursor);
    } else {
      cursor = stored;
    }
  }
  return {
    loaded: true,
    items,
    cursor,
    hasMore: result.hasMore,
    hitPageLimit: result.hitPageLimit,
    failure: null,
  };
}

/**
 * 「全部已读」（规格 A-86）：把这一栏的游标拨到已加载的最新序号，写本地存储、不发请求、不动另一栏。
 * hasMore 为真时按钮点不动，这里同样拒绝拨动，免得把没加载完的算成已读。
 */
export function markColumnAllRead(
  current: ColumnState,
  store: CursorStore,
  userId: string,
  audience: ReceiptAudience,
): ColumnState {
  if (!current.loaded || current.hasMore) return current;
  const nextCursor = Math.max(current.cursor, maxSeqOf(current.items));
  writeCursor(store, userId, audience, nextCursor);
  return { ...current, cursor: nextCursor };
}

/** 一栏里序号大于游标的条数（未读数）。还没加载成时回 0。 */
export function unreadCountOf(column: Pick<ColumnState, "loaded" | "items" | "cursor">): number {
  if (!column.loaded) return 0;
  let count = 0;
  for (const item of column.items) if (item.seq > column.cursor) count += 1;
  return count;
}

/** 单栏未读数的展示：撞五页上限且未读到 1000 时写「1000+」（规格 A-84）。 */
export function formatColumnUnread(
  column: Pick<ColumnState, "loaded" | "items" | "cursor" | "hitPageLimit">,
): string {
  const count = unreadCountOf(column);
  if (count >= UNREAD_CAP && column.hitPageLimit) return "1000+";
  return String(count);
}

/**
 * 侧栏项上的徽章文字（规格 A-87、A-89）：两栏未读之和；没有未读不显示（回 null）；
 * 任一栏首次就拉失败不画（不冒充零）。
 */
export function totalBadgeLabel(user: ColumnState, platform: ColumnState): string | null {
  if (!user.loaded || !platform.loaded) return null;
  const userUnread = unreadCountOf(user);
  const platformUnread = unreadCountOf(platform);
  const total = userUnread + platformUnread;
  if (total === 0) return null;
  if (
    (userUnread >= UNREAD_CAP && user.hitPageLimit) ||
    (platformUnread >= UNREAD_CAP && platform.hitPageLimit) ||
    (total >= UNREAD_CAP && (user.hitPageLimit || platform.hitPageLimit))
  ) {
    return "1000+";
  }
  return String(total);
}

/** 回执状态给人看的一对：色和词（规格 A-82：完成、受阻、失败）。 */
export function receiptStatusInfo(status: ReceiptStatus): { tone: StatusTone; label: string } {
  switch (status) {
    case "done":
      return { tone: "ok", label: "完成" };
    case "blocked":
      return { tone: "warn", label: "受阻" };
    case "failed":
      return { tone: "fail", label: "失败" };
  }
}

/** 回执行上的工程显示（规格 A-82、A-83）：工程清单取到了但找不到就是「工程已删除」，不给跳工程入口。 */
export function receiptProjectInfo(
  projectId: string,
  projects: readonly Project[] | undefined,
): { label: string; deleted: boolean } {
  if (projects === undefined) return { label: projectId.slice(0, 8), deleted: false };
  const found = projects.find((project) => project.id === projectId);
  if (found === undefined) return { label: "工程已删除", deleted: true };
  return { label: displayNameOf(found), deleted: false };
}

/**
 * 回执行上「来自哪个沙盒」（规格 A-82、设计 13 裁决 8）：
 * 主会话和聊天位（sandboxId 为空）不显示；沙盒行经这个工程的会话清单对，对不上写「沙盒已废弃」。
 */
export function receiptSandboxLabel(
  receipt: Pick<Receipt, "sandboxId" | "sessionId">,
  sessions: readonly Session[] | undefined,
): string | null {
  if (receipt.sandboxId === null) return null;
  if (sessions === undefined) return null;
  const match = sessions.find(
    (session) => session.kind === "sandbox" && session.id === receipt.sessionId,
  );
  if (match === undefined) return "沙盒已废弃";
  return match.name !== "" ? match.name : "沙盒会话";
}
