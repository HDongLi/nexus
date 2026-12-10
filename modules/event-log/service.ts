import { eventEnvelope } from "@nexus/contracts";
import type { Db, Tx } from "@nexus/db";
import {
  createEventRepo,
  type EventListAfterQuery,
  type EventListQuery,
  type EventRepo,
  type EventRow,
} from "./repo.ts";

/** 对外的事件记录：时间是 ISO 字符串，没有的可选项就不出现（不把 null 漏给调用方）。 */
export interface EventRecord {
  id: number;
  type: string;
  source: string;
  subject?: string;
  payload: unknown;
  occurredAt: string;
  traceId?: string;
}

export interface EmitInput {
  type: string;
  source: string;
  subject?: string;
  payload: unknown;
  /** 不给就用现在。测试和补录历史时给。 */
  occurredAt?: string;
  traceId?: string;
}

export interface ListAfterInput {
  /** 上次消费到的最大事件编号；从头消费传 0。 */
  afterId: number;
  /** 单批条数：缺省 100，钳制在 1..500。 */
  limit?: number | undefined;
}

export type EventListener = () => void;

export interface EventLog {
  /**
   * 写一条事件。给了 tx 就和调用方的业务写入在同一个事务里：一起成，或者一起败。
   * 这就是「事务性发件箱」的全部：事件不会比业务先落地，也不会丢。
   *
   * 唤醒语义（2026-12-10 ADR 0008）：未传 tx 时写入即已落库，自动经 queueMicrotask 非阻塞唤醒订阅者；
   * 传了 tx 时不在事务提交前抢跑唤醒，调用方可在事务 commit 后显式调 notify()，配合消费者定时轮询兜底。
   */
  emit(input: EmitInput, tx?: Tx): Promise<EventRecord>;
  /** 新的在前。limit 上限 200。 */
  list(query: Omit<EventListQuery, "limit"> & { limit?: number }): Promise<EventRecord[]>;
  /** 按 id 严格升序游标读取（WHERE id > afterId ORDER BY id ASC）。limit 缺省 100，范围 1..500。 */
  listAfter(input: ListAfterInput): Promise<EventRecord[]>;
  /** 注册进程内轻量唤醒钩子，返回幂等的取消订阅函数。回调不携带事件，消费一律走 listAfter。 */
  subscribe(listener: EventListener): () => void;
  /** 显式触发一次 queueMicrotask 非阻塞唤醒，供外部包裹事务在 commit 之后调用。 */
  notify(): void;
}

const MAX_LIMIT = 200;
const DEFAULT_AFTER_LIMIT = 100;
const MAX_AFTER_LIMIT = 500;

/** 事件不合信封时抛这个。message 里带哪一项不对。 */
export class InvalidEventError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`事件不合信封：${issues.join("；")}`);
    this.name = "InvalidEventError";
    this.issues = issues;
  }
}

function toRecord(row: EventRow): EventRecord {
  return {
    id: row.id,
    type: row.type,
    source: row.source,
    ...(row.subject === null ? {} : { subject: row.subject }),
    payload: row.payload,
    occurredAt: row.occurredAt.toISOString(),
    ...(row.traceId === null ? {} : { traceId: row.traceId }),
  };
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function invokeListenerSafely(listener: EventListener): void {
  try {
    const out: unknown = listener();
    if (isPromiseLike(out)) {
      out.then(undefined, () => {
        // 2026-12-10 ADR 0008：监听者若返回被拒绝的 Promise，在此隔离以免产生未捕获拒绝。
      });
    }
  } catch {
    // 2026-12-10 ADR 0008：单个监听者抛错在此隔离，不传染其余监听者，也不影响主业务写路径。
  }
}

interface Subscription {
  readonly listener: EventListener;
}

export function createEventLog(deps: { db: Db; repo?: EventRepo }): EventLog {
  const repo = deps.repo ?? createEventRepo();
  const subscriptions = new Set<Subscription>();

  function notify(): void {
    if (subscriptions.size === 0) return;
    queueMicrotask(() => {
      const snapshot = Array.from(subscriptions);
      for (const sub of snapshot) {
        if (!subscriptions.has(sub)) continue;
        invokeListenerSafely(sub.listener);
      }
    });
  }

  return {
    async emit(input, tx) {
      const parsed = eventEnvelope.safeParse({
        type: input.type,
        source: input.source,
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        payload: input.payload,
        occurredAt: input.occurredAt ?? new Date().toISOString(),
        ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
      });
      if (!parsed.success) {
        throw new InvalidEventError(
          parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
        );
      }
      const row = await repo.insert(tx ?? deps.db, {
        type: parsed.data.type,
        source: parsed.data.source,
        subject: parsed.data.subject ?? null,
        payload: parsed.data.payload,
        occurredAt: new Date(parsed.data.occurredAt),
        traceId: parsed.data.traceId ?? null,
      });
      // 2026-12-10 ADR 0008：仅独立写入（已落库）自动唤醒；带 tx 的写入等外部事务 commit 后再 notify。
      if (tx === undefined) {
        notify();
      }
      return toRecord(row);
    },

    async list(query) {
      const rows = await repo.list(deps.db, {
        type: query.type,
        subject: query.subject,
        after: query.after,
        limit: Math.min(Math.max(query.limit ?? 50, 1), MAX_LIMIT),
      });
      return rows.map(toRecord);
    },

    async listAfter(input) {
      if (!Number.isSafeInteger(input.afterId) || input.afterId < 0) {
        throw new RangeError(`afterId 必须是非负安全整数，收到：${String(input.afterId)}`);
      }
      const rawLimit = input.limit ?? DEFAULT_AFTER_LIMIT;
      if (Number.isNaN(rawLimit)) {
        throw new RangeError("limit 不能是 NaN");
      }
      const query: EventListAfterQuery = {
        afterId: input.afterId,
        limit: Math.min(Math.max(Math.trunc(rawLimit), 1), MAX_AFTER_LIMIT),
      };
      const rows = await repo.listAfter(deps.db, query);
      return rows.map(toRecord);
    },

    subscribe(listener) {
      const sub: Subscription = { listener };
      subscriptions.add(sub);
      return () => {
        subscriptions.delete(sub);
      };
    },

    notify,
  };
}
