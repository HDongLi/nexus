import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import type { EnqueueInternalInput, EnqueueResult } from "@nexus/queue";
import { parseEventPayload, type AppTasksEventName } from "./events.ts";
import { createAppTasksRepo, type AppTasksRepo } from "./repo.ts";

/**
 * 托管应用任务投递模块共享依赖、默认调参与上下文（设计 P4，2026-12-07）。
 */

export interface AppTasksLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

export interface AppTasksQueuePort {
  enqueueInternal(input: EnqueueInternalInput): Promise<EnqueueResult>;
}

export type ProjectExists = (projectId: string) => Promise<boolean>;

export interface AppTasksTuning {
  /** 投递请求体上限字节（缺省 256 KiB，AT-11）。 */
  maxBodyBytes: number;
}

export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

export const DEFAULT_TUNING: Readonly<AppTasksTuning> = {
  maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
};

export interface AppTasksDeps {
  db: Db;
  eventLog: Pick<EventLog, "emit">;
  projectExists: ProjectExists;
  queue: AppTasksQueuePort;
  repo?: AppTasksRepo;
  log?: AppTasksLog;
  now?: () => Date;
  tuning?: Partial<AppTasksTuning>;
}

export interface ResolvedAppTasksDeps {
  db: Db;
  eventLog: Pick<EventLog, "emit">;
  projectExists: ProjectExists;
  queue: AppTasksQueuePort;
  repo: AppTasksRepo;
  log: AppTasksLog;
  now: () => Date;
  tuning: AppTasksTuning;
}

export interface EmitMeta {
  subject?: string | undefined;
  traceId?: string | undefined;
}

export interface AppTasksContext {
  deps: ResolvedAppTasksDeps;
  now(): Date;
  emit(
    tx: Tx | undefined,
    type: AppTasksEventName,
    payload: unknown,
    meta?: EmitMeta,
  ): Promise<EventRecord>;
}

export function resolveAppTasksDeps(deps: AppTasksDeps): ResolvedAppTasksDeps {
  return {
    db: deps.db,
    eventLog: deps.eventLog,
    projectExists: deps.projectExists,
    queue: deps.queue,
    repo: deps.repo ?? createAppTasksRepo(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    tuning: { ...DEFAULT_TUNING, ...deps.tuning },
  };
}

export function createAppTasksContext(deps: ResolvedAppTasksDeps): AppTasksContext {
  return {
    deps,
    now: deps.now,
    async emit(tx, type, payload, meta) {
      const validated = parseEventPayload(type, payload);
      return deps.eventLog.emit(
        {
          type,
          source: "app-tasks",
          payload: validated,
          occurredAt: deps.now().toISOString(),
          ...(meta?.subject === undefined ? {} : { subject: meta.subject }),
          ...(meta?.traceId === undefined ? {} : { traceId: meta.traceId }),
        },
        tx,
      );
    },
  };
}
