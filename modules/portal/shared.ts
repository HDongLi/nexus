import type { CurrentUser } from "@nexus/contracts";
import type { Db, Tx } from "@nexus/db";
import type { BindingShape, DeployedTarget } from "@nexus/deploy";
import type { EventLog, EventRecord } from "@nexus/event-log";
import type { ProjectRecord } from "@nexus/projects";
import type { ServerFacts } from "@nexus/servers";
import type { ZodType } from "zod";
import { payloadSchemas } from "./events.ts";
import { createPortalRepo, type PortalEntryRow, type PortalRepo } from "./repo.ts";
import type { AppEntryConfig, ProdAdminApp } from "./schemas.ts";

/**
 * 门户模块的共享类型、默认入口配置与上下文（设计 P2「模块边界」，2026-12-06 W2-P2-BE）。
 * 跨模块只依赖只读出口（projects / deploy / servers）与 event-log，零执行器与 git 调用（AP-04）。
 */

export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

/** 门户聚合只需要工程记录里的这四个公开展示字段。 */
export type PortalProject = Pick<ProjectRecord, "id" | "slug" | "displayName" | "avatar">;

/** 尚未自定义入口的工程默认配置（规格 AP-05；2026-12-11 T-0123 含默认空分组）。 */
export const DEFAULT_ENTRY: Readonly<AppEntryConfig> = {
  entryMode: "subpath",
  subpath: "",
  externalUrl: "",
  icon: "",
  description: "",
  category: "",
  published: true,
  sortOrder: 0,
};

export function toAppEntryConfig(row: PortalEntryRow | undefined): AppEntryConfig {
  if (row === undefined) return { ...DEFAULT_ENTRY };
  return {
    entryMode: row.entryMode as AppEntryConfig["entryMode"],
    subpath: row.subpath,
    externalUrl: row.externalUrl,
    icon: row.icon,
    description: row.description,
    category: row.category,
    published: row.published,
    sortOrder: row.sortOrder,
  };
}

export interface PortalProjectsPort {
  list(caller: Caller): Promise<PortalProject[]>;
  slugOf(projectId: string): Promise<string | undefined>;
  groupCoverageByProject(): Promise<Map<string, number>>;
  isProjectAdmin(projectId: string, userId: string): Promise<boolean>;
  listAdministeredProjectIds(userId: string): Promise<string[]>;
  viewerCoverageByProject(): Promise<ReadonlyMap<string, number>>;
}

export interface PortalDeployPort {
  listAllBindings(): Promise<BindingShape[]>;
  deployedTargetOf(projectId: string): Promise<DeployedTarget | undefined>;
}

export interface PortalServersPort {
  factsOf(serverId: string): Promise<ServerFacts | undefined>;
}

export interface PortalDeps {
  db: Db;
  repo?: PortalRepo;
  eventLog: Pick<EventLog, "emit">;
  projects: PortalProjectsPort;
  deploy: PortalDeployPort;
  servers: PortalServersPort;
  now?: () => Date;
}

export interface ResolvedPortalDeps extends PortalDeps {
  repo: PortalRepo;
  now: () => Date;
}

export interface PortalContext {
  deps: ResolvedPortalDeps;
  now(): Date;
  emit(
    tx: Tx,
    type: string,
    subject: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<EventRecord>;
}

export type ListAdminAppsResult = { kind: "ok"; apps: ProdAdminApp[] } | { kind: "forbidden" };

export type UpsertEntryResult =
  | { kind: "ok"; entry: AppEntryConfig; resolvedEntryUrl: string }
  | { kind: "forbidden" }
  | { kind: "not_found" }
  | { kind: "invalid"; field: string; message: string }
  | { kind: "subpath_reserved"; segment: string }
  | { kind: "insecure_entry_url" }
  | { kind: "subpath_taken" };

export type ResetEntryResult = { kind: "ok" } | { kind: "forbidden" } | { kind: "not_found" };

export function resolvePortalDeps(deps: PortalDeps): ResolvedPortalDeps {
  return {
    ...deps,
    repo: deps.repo ?? createPortalRepo(),
    now: deps.now ?? ((): Date => new Date()),
  };
}

const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

export function createPortalContext(deps: ResolvedPortalDeps): PortalContext {
  return {
    deps,
    now: deps.now,
    async emit(tx, type, subject, payload, traceId) {
      const schema = PAYLOAD_SCHEMAS[type];
      if (schema !== undefined && !schema.safeParse(payload).success) {
        throw new Error(
          `事件 ${type} 的 payload 不合形状：${JSON.stringify(Object.keys(payload as object))}`,
        );
      }
      return deps.eventLog.emit(
        {
          type,
          source: "portal",
          subject,
          payload,
          occurredAt: deps.now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
  };
}

export { isForeignKeyViolation, isUniqueViolation } from "@nexus/db";
