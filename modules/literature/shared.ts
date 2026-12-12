import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import { createRealTimers, type Timers } from "@nexus/timers";
import type { ZodType } from "zod";
import { payloadSchemas } from "./events.ts";
import { createLiteratureTaxonomyRepo, type LiteratureTaxonomyRepo } from "./repo-taxonomy.ts";
import { createLiteratureTokensRepo, type LiteratureTokensRepo } from "./repo-tokens.ts";
import { createLiteratureRepo, type LiteratureRepo } from "./repo.ts";

/**
 * 纯粹文献馆共享依赖、调参与上下文（2026-12-10 T-0120，设计 3A §4）。
 * 严守纯粹历史档案馆边界：零规则引擎、零 AI 模型调用、零向队列或会话派单副作用。
 */

export const LITERATURE_CONSUMER_NAME = "literature-main" as const;
export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
export const ZERO_PROJECT_ID = "00000000-0000-0000-0000-000000000000";

export interface LiteratureCaller {
  id: string;
  isAdmin: boolean;
  groupIds: string[];
}

export interface LiteratureInspectionHit {
  readonly type: string;
  readonly count: number;
}

export interface LiteratureInspectionResult {
  readonly text: string;
  readonly hits: readonly LiteratureInspectionHit[];
  readonly verdict: "passed" | "redacted" | "blocked";
}

export type LiteratureInspection = (
  text: string,
  direction: "in" | "out",
  projectId: string,
) => LiteratureInspectionResult;

export interface LiteratureLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  info?(info: Record<string, unknown>, message: string): void;
}

export interface LiteratureTuning {
  /** R223 外部机器事件单次请求体硬上限（缺省 256 KiB = 262144 字节）。 */
  maxBodyBytes: number;
  /** EventLog 游标定时兜底轮询周期（ADR 0008，缺省 2 秒）。 */
  pollIntervalMs: number;
  /** 单批游标消费条数上限（缺省 100）。 */
  batchLimit: number;
}

export const DEFAULT_LITERATURE_TUNING: Readonly<LiteratureTuning> = {
  maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  pollIntervalMs: 2_000,
  batchLimit: 100,
};

export interface LiteratureDeps {
  db: Db;
  repo?: LiteratureRepo | undefined;
  tokensRepo?: LiteratureTokensRepo | undefined;
  taxonomyRepo?: LiteratureTaxonomyRepo | undefined;
  eventLog: Pick<EventLog, "emit" | "listAfter" | "subscribe" | "notify">;
  /** 同步 9 类凭据检查件（组合根接 inspection.inspect）。 */
  inspect: LiteratureInspection;
  /** 工程编辑可见性只读判定（组合根接 projects.service.canEdit）。 */
  canEditProject: (caller: LiteratureCaller, projectId: string) => Promise<boolean>;
  /** 调用方有编辑权的工程编号清单（组合根接 projects.service.listEditable）。 */
  listEditableProjectIds: (caller: LiteratureCaller) => Promise<readonly string[]>;
  /** 调用方是否为指定工程的工程管理员（组合根接 projects.service.isProjectAdmin）。 */
  isProjectAdmin: (projectId: string, userId: string) => Promise<boolean>;
  /** 工程编号存在性核验（组合根接 projects.service.slugOf）。 */
  projectExists: (projectId: string) => Promise<boolean>;
  /** 按工程短名反查工程编号（组合根接 projects.service.bySlug，供 kuma-bridge 绑定工程）。 */
  resolveProjectIdBySlug: (slug: string) => Promise<string | undefined>;
  /** 事务外只读读取工程在门户配置的业务域分组（组合根经 @nexus/portal createPortalRepo 注入）。 */
  resolveProjectBusinessDomain?: ((projectId: string) => Promise<string | undefined>) | undefined;
  timers?: Timers | undefined;
  log?: LiteratureLog | undefined;
  now?: (() => Date) | undefined;
  tuning?: Partial<LiteratureTuning> | undefined;
}

export interface ResolvedLiteratureDeps {
  db: Db;
  repo: LiteratureRepo;
  tokensRepo: LiteratureTokensRepo;
  taxonomyRepo: LiteratureTaxonomyRepo;
  eventLog: Pick<EventLog, "emit" | "listAfter" | "subscribe" | "notify">;
  inspect: LiteratureInspection;
  canEditProject: (caller: LiteratureCaller, projectId: string) => Promise<boolean>;
  listEditableProjectIds: (caller: LiteratureCaller) => Promise<readonly string[]>;
  isProjectAdmin: (projectId: string, userId: string) => Promise<boolean>;
  projectExists: (projectId: string) => Promise<boolean>;
  resolveProjectIdBySlug: (slug: string) => Promise<string | undefined>;
  resolveProjectBusinessDomain: (projectId: string) => Promise<string | undefined>;
  timers: Timers;
  log: LiteratureLog;
  now: () => Date;
  tuning: LiteratureTuning;
}

export interface LiteratureContext {
  deps: ResolvedLiteratureDeps;
  now(): Date;
  emit(
    tx: Tx | undefined,
    type: string,
    payload: unknown,
    options?: { subject?: string | undefined; traceId?: string | undefined; occurredAt?: string },
  ): Promise<EventRecord>;
}

export function resolveLiteratureDeps(deps: LiteratureDeps): ResolvedLiteratureDeps {
  return {
    db: deps.db,
    repo: deps.repo ?? createLiteratureRepo(),
    tokensRepo: deps.tokensRepo ?? createLiteratureTokensRepo(),
    taxonomyRepo: deps.taxonomyRepo ?? createLiteratureTaxonomyRepo(),
    eventLog: deps.eventLog,
    inspect: deps.inspect,
    canEditProject: deps.canEditProject,
    listEditableProjectIds: deps.listEditableProjectIds,
    isProjectAdmin: deps.isProjectAdmin,
    projectExists: deps.projectExists,
    resolveProjectIdBySlug: deps.resolveProjectIdBySlug,
    resolveProjectBusinessDomain: deps.resolveProjectBusinessDomain ?? (async () => undefined),
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? (() => new Date()),
    tuning: { ...DEFAULT_LITERATURE_TUNING, ...deps.tuning },
  };
}

const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

export function createLiteratureContext(deps: ResolvedLiteratureDeps): LiteratureContext {
  return {
    deps,
    now: deps.now,
    async emit(tx, type, payload, options) {
      const schema = PAYLOAD_SCHEMAS[type];
      if (schema !== undefined && !schema.safeParse(payload).success) {
        throw new Error(`事件 ${type} 的 payload 不合严格形状`);
      }
      return deps.eventLog.emit(
        {
          type,
          source: "literature",
          ...(options?.subject === undefined ? {} : { subject: options.subject }),
          payload,
          occurredAt: options?.occurredAt ?? deps.now().toISOString(),
          ...(options?.traceId === undefined ? {} : { traceId: options.traceId }),
        },
        tx,
      );
    },
  };
}
