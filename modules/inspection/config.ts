import { CONFIG_UPDATED, type ConfigChanges } from "./events.ts";
import type { ConfigColumns } from "./repo.ts";
import { DEFAULT_CONFIG, applyChanges, changesOf, type ConfigValues } from "./rules.ts";
import type { NewConfigRow } from "./schema.ts";
import type { ConfigPatch, InspectionConfigShape } from "./schemas.ts";
import type { InspectionContext } from "./shared.ts";

/**
 * 配置（规格 IN-09 到 IN-14；设计 12「表」「检查件与配置快照」，2026-12-03 T-0095）：读配置（行，或代码里的缺省）、
 * 改配置的那个事务、启动补行。SQL 在 repo.ts；这里只有事务的边界和快照的换法。
 *
 * 配置快照是模块进程里存着的一份：检查件每次调用读它（同步、不读库），改配置的事务提交之后换上新的——
 * 下一条消息就按新配置处置，不用重启。平台是单进程的（2026-11-29 实现定下），写者只有本模块。
 */

export interface ConfigStore {
  get(): ConfigValues;
  set(values: ConfigValues): void;
}

export function createConfigStore(initial: ConfigValues = DEFAULT_CONFIG): ConfigStore {
  let current: ConfigValues = { ...initial };
  return {
    get: () => current,
    set: (values) => {
      current = { ...values };
    },
  };
}

/** 五个叶子摊平的一层翻成接口上的两层。 */
export function toShape(values: ConfigValues): InspectionConfigShape {
  return {
    enabled: values.enabled,
    model: {
      enabled: values.modelEnabled,
      url: values.url,
      timeoutMs: values.timeoutMs,
      threshold: values.threshold,
    },
  };
}

/** 表里的一行翻成五个叶子。 */
export function fromRow(row: {
  enabled: boolean;
  modelEnabled: boolean;
  modelUrl: string;
  modelTimeoutMs: number;
  modelThreshold: number;
}): ConfigValues {
  return {
    enabled: row.enabled,
    modelEnabled: row.modelEnabled,
    url: row.modelUrl,
    timeoutMs: row.modelTimeoutMs,
    threshold: row.modelThreshold,
  };
}

/** 五个叶子写成一整行（启动补行、改配置时没有行的场合用）。 */
export function toRow(values: ConfigValues, at: Date): NewConfigRow {
  return {
    id: 1,
    enabled: values.enabled,
    modelEnabled: values.modelEnabled,
    modelUrl: values.url,
    modelTimeoutMs: values.timeoutMs,
    modelThreshold: values.threshold,
    updatedAt: at,
  };
}

/** changes 里真变了的叶子对应要写的列（只有这几列进 SET）。 */
export function columnsOf(changes: ConfigChanges): ConfigColumns {
  return {
    ...(changes.enabled === undefined ? {} : { enabled: changes.enabled.to }),
    ...(changes.modelEnabled === undefined ? {} : { modelEnabled: changes.modelEnabled.to }),
    ...(changes.url === undefined ? {} : { modelUrl: changes.url.to }),
    ...(changes.timeoutMs === undefined ? {} : { modelTimeoutMs: changes.timeoutMs.to }),
    ...(changes.threshold === undefined ? {} : { modelThreshold: changes.threshold.to }),
  };
}

/**
 * 启动补行（规格 IN-09「缺省值写在代码里」）：`INSERT … ON CONFLICT (id) DO NOTHING`，已经有行就什么都不做；
 * 然后读那一行装进快照。读到没有行（启动那一步没跑过的场合）按缺省值算。
 */
export async function loadAtBoot(ctx: InspectionContext, store: ConfigStore): Promise<void> {
  await ctx.deps.repo.seed(ctx.deps.db, toRow(DEFAULT_CONFIG, ctx.now()));
  const row = await ctx.deps.repo.read(ctx.deps.db);
  store.set(row === undefined ? { ...DEFAULT_CONFIG } : fromRow(row));
}

export interface UpdateOutcome {
  config: InspectionConfigShape;
  /** 真变了的叶子；什么都没变是 undefined（不写、不发）。 */
  changes: ConfigChanges | undefined;
}

/**
 * 改配置（规格 IN-11、IN-12、IN-13、IN-30）：一个事务里 `SELECT … FOR UPDATE` 读现状，在内存里只把请求带了的叶子
 * 并上去、算出真变了的叶子，再一条 upsert 写回去，同一个事务里发事件。仓储在写入后抛错则两样都没有。
 * 读配置那一句抛错：事务作废、回 500，不把读失败当成空配置（B-041 的教训正是「读不了就当空」）。
 * 快照在事务提交之后才换：回滚了快照不动。换快照之前提交已经落定，所以读到新快照的下一条消息一定看得到库里的新配置。
 */
export async function updateConfig(
  ctx: InspectionContext,
  store: ConfigStore,
  actorId: string,
  patch: ConfigPatch,
  traceId: string | undefined,
): Promise<UpdateOutcome> {
  const { db, repo } = ctx.deps;
  const outcome = await db.transaction(async (tx) => {
    const row = await repo.readForUpdate(tx);
    const current = row === undefined ? { ...DEFAULT_CONFIG } : fromRow(row);
    const changes = changesOf(current, patch);
    if (changes === undefined) return { config: toShape(current), changes: undefined };
    const at = ctx.now();
    const written = await repo.write(
      tx,
      toRow(applyChanges(current, changes), at),
      columnsOf(changes),
    );
    await ctx.emit(tx, CONFIG_UPDATED, { actorId, changes }, traceId);
    return { config: toShape(fromRow(written)), changes };
  });
  store.set({
    enabled: outcome.config.enabled,
    modelEnabled: outcome.config.model.enabled,
    url: outcome.config.model.url,
    timeoutMs: outcome.config.model.timeoutMs,
    threshold: outcome.config.model.threshold,
  });
  return outcome;
}

/**
 * 进程内把改配置的调用排成先后（2026-12-03 实现定下）：行锁保证两个并发事务在库里各改各的列都生效，
 * 可「提交之后换快照」那一步在两个事务几乎同时提交时次序没有保证——后提交的那一个该赢。写者只有本模块、
 * 管员一只手数得过来，排成先后代价是几毫秒，换来快照的次序确定。库里的行锁照旧是真并发的保险（多进程那天）。
 */
export function createSerialQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work);
    tail = result.catch(() => undefined);
    return result;
  };
}
