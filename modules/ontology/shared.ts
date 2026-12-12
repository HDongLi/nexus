import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import { createRealTimers, type Timers } from "@nexus/timers";
import { createOntologyRepo, type OntologyRepo } from "./repo.ts";

/**
 * 客观语义本体共享依赖与运行配置（2026-12-12 T-0134，设计 §2.2）。
 * 严守休谟法则：零 import 任何业务模块，仅经组合根注入工程可见性纯只读闭包用于两级管理员可见范围裁剪。
 */

export const ONTOLOGY_CONSUMER_NAME = "ontology.projector" as const;

export interface OntologyCaller {
  id: string;
  isAdmin: boolean;
  groupIds: string[];
}

export interface OntologyLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  info?(info: Record<string, unknown>, message: string): void;
}

export interface OntologyTuning {
  /** EventLog 游标定时兜底轮询周期（ADR 0008，缺省 2 秒）。 */
  pollIntervalMs: number;
  /** 单批游标消费上限（缺省 100）。 */
  batchLimit: number;
}

export const DEFAULT_ONTOLOGY_TUNING: Readonly<OntologyTuning> = {
  pollIntervalMs: 2_000,
  batchLimit: 100,
};

export interface OntologyDeps {
  db: Db;
  repo?: OntologyRepo | undefined;
  eventLog: Pick<EventLog, "listAfter" | "subscribe">;
  /** 工程编辑可见性只读判定（组合根可接 projects.service.canEdit，可选）。 */
  canEditProject?: ((caller: OntologyCaller, projectId: string) => Promise<boolean>) | undefined;
  /** 调用方有编辑权的工程编号清单（组合根接 projects.service.listEditable）。 */
  listEditableProjectIds: (caller: OntologyCaller) => Promise<readonly string[]>;
  timers?: Timers | undefined;
  log?: OntologyLog | undefined;
  now?: (() => Date) | undefined;
  tuning?: Partial<OntologyTuning> | undefined;
}

export interface ResolvedOntologyDeps {
  db: Db;
  repo: OntologyRepo;
  eventLog: Pick<EventLog, "listAfter" | "subscribe">;
  canEditProject: (caller: OntologyCaller, projectId: string) => Promise<boolean>;
  listEditableProjectIds: (caller: OntologyCaller) => Promise<readonly string[]>;
  timers: Timers;
  log: OntologyLog;
  now: () => Date;
  tuning: OntologyTuning;
}

export function resolveOntologyDeps(deps: OntologyDeps): ResolvedOntologyDeps {
  return {
    db: deps.db,
    repo: deps.repo ?? createOntologyRepo(),
    eventLog: deps.eventLog,
    canEditProject:
      deps.canEditProject ??
      (async (caller, projectId) => {
        if (caller.isAdmin) return true;
        const ids = await deps.listEditableProjectIds(caller);
        return ids.includes(projectId);
      }),
    listEditableProjectIds: deps.listEditableProjectIds,
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? (() => new Date()),
    tuning: { ...DEFAULT_ONTOLOGY_TUNING, ...deps.tuning },
  };
}
