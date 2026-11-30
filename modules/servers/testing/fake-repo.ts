import type { Db, Executor as DbExecutor, Tx } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { createServersModule, type ServersModule } from "../index.ts";
import type { Connection, Executor } from "../executor.ts";
import type {
  NewServer,
  ProbeTarget,
  ServerRecord,
  ServersRepo,
  SettingsRecord,
  VisibilityScope,
} from "../repo.ts";
import type { Visibility } from "../shared.ts";
import { createFakeExecutor, type FakeExecutor } from "./fake-executor.ts";
import { createFakeClockTimers, type FakeClock, type FakeTimers } from "@nexus/timers";

/**
 * 用例层单元测试的现场（只有测试会 import）：内存版的仓储（照 ServersRepo 的契约写，不碰数据库）、
 * 记下每条事件的假事件日志、假执行器、假定时器，装成一个真的模块。
 * 事务不回滚（这里没有事务）——「写入之后抛错、事件跟着回滚」那类断言留给集成测试（规格 RL-62）。
 */

export type WriteName =
  | "insert"
  | "updateProfile"
  | "delete"
  | "touch"
  | "saveSettings"
  | "clearSettings"
  | "resetReachability"
  | "flipReachability"
  | "touchReachability"
  | "replaceServersForGroup";

const WRITE_NAMES: WriteName[] = [
  "insert",
  "updateProfile",
  "delete",
  "touch",
  "saveSettings",
  "clearSettings",
  "resetReachability",
  "flipReachability",
  "touchReachability",
  "replaceServersForGroup",
];

export interface FakeRepo extends ServersRepo {
  /** 全部记录，按插入先后。测试直接读。 */
  readonly rows: ServerRecord[];
  readonly settings: Map<string, SettingsRecord>;
  readonly claims: Array<{ serverId: string; groupId: string }>;
  /** 每个写方法被调了几次（「没变不写」的断言用）。 */
  readonly writes: Record<WriteName, number>;
}

/**
 * 仿数据库的错误：drizzle 把数据库的错误包在它自己的 DrizzleQueryError 的 cause 上，
 * 错误码在 cause 上（AGENTS.md「今天踩过的坑」；isUniqueViolation、isForeignKeyViolation 沿链找）。
 */
export function pgError(code: string, constraint?: string): Error {
  const dbError = Object.assign(new Error(`库拒绝了（${code}）`), {
    code,
    ...(constraint === undefined ? {} : { constraint }),
  });
  return new Error("Failed query: update servers …", { cause: dbError });
}

const copy = <T extends object>(value: T): T => ({ ...value });

const byLowerName = (left: ServerRecord, right: ServerRecord): number => {
  const order = left.name.toLowerCase().localeCompare(right.name.toLowerCase());
  return order === 0 ? left.id.localeCompare(right.id) : order;
};

export function createFakeRepo(): FakeRepo {
  const rows: ServerRecord[] = [];
  const settings = new Map<string, SettingsRecord>();
  const claims: Array<{ serverId: string; groupId: string }> = [];
  const writes = Object.fromEntries(WRITE_NAMES.map((name) => [name, 0])) as Record<
    WriteName,
    number
  >;

  const visible = (row: ServerRecord, scope: VisibilityScope): boolean =>
    scope.kind === "all" ||
    !claims.some((claim) => claim.serverId === row.id) ||
    claims.some((claim) => claim.serverId === row.id && scope.groupIds.includes(claim.groupId));
  const rowOf = (id: string): ServerRecord | undefined => rows.find((row) => row.id === id);
  const hasProfile = (id: string): boolean => settings.get(id)?.connHost != null;
  /** 这台现在的档案就是探的那一份（审查 D-01）：三个连接列逐个相等，同真仓储的 profileIs。 */
  const isProfile = (id: string, probed: Connection): boolean => {
    const setting = settings.get(id);
    return (
      setting !== undefined &&
      setting.connUser === probed.user &&
      setting.connHost === probed.host &&
      setting.connPort === probed.port
    );
  };

  return {
    rows,
    settings,
    claims,
    writes,
    async insert(_ex: DbExecutor, row: NewServer) {
      writes.insert += 1;
      const lower = row.name.toLowerCase();
      if (rows.some((other) => other.name.toLowerCase() === lower)) {
        throw pgError("23505", "servers_name_lower_idx");
      }
      const record: ServerRecord = {
        ...row,
        reachability: row.reachability ?? "unknown",
        reachabilityCheckedAt: row.reachabilityCheckedAt ?? null,
        lastReachableAt: row.lastReachableAt ?? null,
      };
      rows.push(record);
      return copy(record);
    },
    async findById(_ex, id) {
      const row = rowOf(id);
      return row === undefined ? undefined : copy(row);
    },
    async listVisible(_ex, scope) {
      return rows
        .filter((row) => visible(row, scope))
        .sort(byLowerName)
        .map(copy);
    },
    async visibleById(_ex, id, scope) {
      const row = rowOf(id);
      return row === undefined || !visible(row, scope) ? undefined : copy(row);
    },
    async updateProfile(_tx, id, profile, at) {
      writes.updateProfile += 1;
      const row = rowOf(id);
      if (row === undefined) return false;
      if (
        Object.entries(profile).every(([key, value]) => row[key as keyof ServerRecord] === value)
      ) {
        return false;
      }
      const lower = profile.name.toLowerCase();
      if (rows.some((other) => other !== row && other.name.toLowerCase() === lower)) {
        throw pgError("23505", "servers_name_lower_idx");
      }
      Object.assign(row, profile, { updatedAt: at });
      return true;
    },
    async delete(_tx, id) {
      writes.delete += 1;
      const index = rows.findIndex((row) => row.id === id);
      if (index < 0) return false;
      rows.splice(index, 1);
      settings.delete(id);
      for (let i = claims.length - 1; i >= 0; i -= 1) {
        if (claims[i]?.serverId === id) claims.splice(i, 1);
      }
      return true;
    },
    async touch(_tx, id, at) {
      writes.touch += 1;
      const row = rowOf(id);
      if (row !== undefined) row.updatedAt = at;
    },
    async settingsOf(_ex, id) {
      const row = settings.get(id);
      return row === undefined ? undefined : copy(row);
    },
    async saveSettings(_tx, id, next) {
      writes.saveSettings += 1;
      settings.set(id, { serverId: id, ...next });
    },
    async clearSettings(_tx, id) {
      writes.clearSettings += 1;
      settings.delete(id);
    },
    async listWithProfile(): Promise<ProbeTarget[]> {
      return rows
        .filter((row) => hasProfile(row.id))
        .sort((left, right) => left.id.localeCompare(right.id))
        .map((row) => {
          const setting = settings.get(row.id);
          return {
            id: row.id,
            connUser: setting?.connUser ?? "",
            connHost: setting?.connHost ?? "",
            connPort: setting?.connPort ?? 0,
          };
        });
    },
    async hasAnyWithProfile() {
      return rows.some((row) => hasProfile(row.id));
    },
    async resetReachability(_tx, id) {
      writes.resetReachability += 1;
      const row = rowOf(id);
      if (row !== undefined) {
        row.reachability = "unknown";
        row.reachabilityCheckedAt = null;
        row.lastReachableAt = null;
      }
    },
    async flipReachability(_tx, id, probed, from, to, at) {
      writes.flipReachability += 1;
      const row = rowOf(id);
      if (row === undefined || row.reachability !== from || !isProfile(id, probed)) return false;
      row.reachability = to;
      row.reachabilityCheckedAt = at;
      if (to === "ok") row.lastReachableAt = at;
      row.updatedAt = at;
      return true;
    },
    async touchReachability(_tx, id, probed, state, at) {
      writes.touchReachability += 1;
      const row = rowOf(id);
      if (row === undefined || row.reachability !== state || !isProfile(id, probed)) return false;
      row.reachabilityCheckedAt = at;
      return true;
    },
    async existingIds(_ex, ids) {
      const wanted = new Set(ids);
      return rows.filter((row) => wanted.has(row.id)).map((row) => row.id);
    },
    async serverIdsForGroup(_ex, groupId) {
      return claims
        .filter((claim) => claim.groupId === groupId)
        .map((claim) => claim.serverId)
        .sort();
    },
    async replaceServersForGroup(_tx, groupId, serverIds) {
      writes.replaceServersForGroup += 1;
      for (let i = claims.length - 1; i >= 0; i -= 1) {
        if (claims[i]?.groupId === groupId) claims.splice(i, 1);
      }
      for (const serverId of serverIds) claims.push({ serverId, groupId });
    },
  };
}

export interface FakeEvent {
  type: string;
  source: string;
  subject?: string;
  payload: unknown;
  traceId?: string;
  occurredAt: string;
}

export interface FakeLogLine {
  level: "warn" | "error" | "debug";
  info: Record<string, unknown>;
  message: string;
}

export interface Harness {
  module: ServersModule;
  repo: FakeRepo;
  fake: FakeExecutor;
  events: FakeEvent[];
  log: FakeLogLine[];
  /** 在不在的组：测试往里加。 */
  groups: Set<string>;
  clock: FakeClock;
  timers: FakeTimers;
  /** 单调时钟：每次读回 value，再加上 step（量验证连接的用时）。 */
  mono: { value: number; step: number };
}

export interface HarnessOptions {
  /** 把假执行器包一层：会抛错的桩、恒不可用的。收到的是现场自己的假执行器（调用记录仍在它身上）。 */
  executor?: (fake: FakeExecutor) => Executor;
  /** 把假仓储包一层：写入之后故意抛错的（翻译成 409 的那类断言）。 */
  wrap?: (repo: FakeRepo) => ServersRepo;
  groupExists?: (groupId: string) => Promise<boolean>;
  canSee?: Visibility;
  tuning?: Parameters<typeof createServersModule>[0]["tuning"];
}

/** 装一个真的模块：仓储、事件日志、执行器、定时器都是假的，库只是一个把事务直接放行的桩。 */
export function createHarness(options: HarnessOptions = {}): Harness {
  const repo = createFakeRepo();
  const events: FakeEvent[] = [];
  const log: FakeLogLine[] = [];
  const groups = new Set<string>();
  const { clock, timers } = createFakeClockTimers();
  const mono = { value: 1_000, step: 237 };
  const fake = createFakeExecutor({ now: clock.now, timers });
  // 事务直接放行：仓储不认执行者。没有回滚——那类断言留给集成测试。
  const db = {
    transaction: <T>(work: (tx: Tx) => Promise<T>): Promise<T> => work({} as Tx),
  } as unknown as Db;
  const module = createServersModule({
    db,
    repo: options.wrap === undefined ? repo : options.wrap(repo),
    eventLog: {
      emit: async (input) => {
        const event: FakeEvent = {
          type: input.type,
          source: input.source,
          ...(input.subject === undefined ? {} : { subject: input.subject }),
          payload: input.payload,
          ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
          occurredAt: input.occurredAt ?? clock.now().toISOString(),
        };
        events.push(event);
        return {
          id: events.length,
          type: event.type,
          source: event.source,
          payload: event.payload,
          occurredAt: event.occurredAt,
        };
      },
    },
    groupExists: options.groupExists ?? (async (groupId: string) => groups.has(groupId)),
    executor: options.executor === undefined ? fake.executor : options.executor(fake),
    ...(options.canSee === undefined ? {} : { canSee: options.canSee }),
    timers,
    log: {
      warn: (info, message) => log.push({ level: "warn", info, message }),
      error: (info, message) => log.push({ level: "error", info, message }),
      debug: (info, message) => log.push({ level: "debug", info, message }),
    },
    now: clock.now,
    mono: () => {
      const value = mono.value;
      mono.value += mono.step;
      return value;
    },
    ...(options.tuning === undefined ? {} : { tuning: options.tuning }),
  });
  return { module, repo, fake, events, log, groups, clock, timers, mono };
}

/** 登好一台的现场：省得每条用例都先登记。 */
export async function registered(
  h: Harness,
  input: Partial<NewServer> = {},
): Promise<ServerRecord> {
  const chief = { id: randomUUID(), isAdmin: true, groupIds: [] };
  const result = await h.module.service.create(
    chief,
    {
      name: input.name ?? `prod-${randomUUID().slice(0, 8)}`,
      baseUrl: input.baseUrl,
      avatar: input.avatar,
      note: input.note,
    },
    undefined,
  );
  if (result.kind !== "ok") throw new Error(`登记没有成：${result.kind}`);
  return result.server;
}
