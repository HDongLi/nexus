import type { BackupModule } from "@nexus/backup";
import type { Db } from "@nexus/db";
import {
  createCosAdapter,
  createDrExtensionModule,
  createKumaClient,
  ensureStagingRoot,
  type DrExtensionModule,
  type DrExtensionRepo,
  type DrTuning,
  type ObjectStoreAdapter,
  type UptimeMonitorAdapter,
} from "@nexus/dr-extension";
import type { EventLog } from "@nexus/event-log";
import type { ProjectsModule } from "@nexus/projects";
import type { Executor, ServersModule } from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import { join } from "node:path";
import type { Logger } from "pino";
import type { DrExtensionRuntimeConfig } from "./config-dr-extension.ts";

/**
 * 异地容灾与外部存活监控定制扩展组合根接线（设计 P6 §2.7，2026-12-07）。
 * 未配置对应环境变量（或显式关闭）时零加载外部适配器、零创建暂存目录；启动期执行一次 reconcileAtBoot()。
 */

export interface DrExtensionOptions {
  repo?: DrExtensionRepo;
  objectStore?: ObjectStoreAdapter | null;
  uptimeMonitor?: UptimeMonitorAdapter | null;
  executor?: Executor;
  timers?: Timers;
  stagingRoot?: string;
  tuning?: Partial<DrTuning>;
  enabledOverride?: boolean;
}

export interface DrExtensionWiringInput {
  db: Db;
  log: Logger;
  dataDir: string;
  now?: () => Date;
  drExtensionConfig?: DrExtensionRuntimeConfig | undefined;
  drExtension?: DrExtensionOptions | undefined;
}

export async function wireDrExtension(
  input: DrExtensionWiringInput,
  parts: {
    backup: BackupModule;
    servers: ServersModule;
    projects: ProjectsModule;
    eventLog: EventLog;
    backupExecutor: Executor;
  },
): Promise<DrExtensionModule> {
  const clock = input.now === undefined ? {} : { now: input.now };
  const timers = input.drExtension?.timers ?? createRealTimers();
  const cfg = input.drExtensionConfig;
  const disabled = input.drExtension?.enabledOverride === false || cfg?.enabled === false;
  const drCfg = disabled ? undefined : cfg?.dr;
  const uptimeCfg = disabled ? undefined : cfg?.uptime;

  const objectStore: ObjectStoreAdapter | undefined = disabled
    ? undefined
    : input.drExtension?.objectStore === null
      ? undefined
      : (input.drExtension?.objectStore ??
        (drCfg === undefined
          ? undefined
          : createCosAdapter({
              secretId: drCfg.secretId,
              secretKey: drCfg.secretKey,
              ...(drCfg.securityToken === undefined ? {} : { securityToken: drCfg.securityToken }),
              bucket: drCfg.bucket,
              region: drCfg.region,
              prefix: drCfg.prefix,
              ...(drCfg.endpoint === undefined ? {} : { endpoint: drCfg.endpoint }),
              storageClass: drCfg.storageClass,
              timeoutMs: drCfg.timeoutMs,
              partSizeBytes: drCfg.partSizeBytes,
              multipartThresholdBytes: drCfg.multipartThresholdBytes,
              bypassProxy: drCfg.bypassProxy,
              timers,
              ...clock,
            })));

  const uptimeMonitor: UptimeMonitorAdapter | undefined = disabled
    ? undefined
    : input.drExtension?.uptimeMonitor === null
      ? undefined
      : (input.drExtension?.uptimeMonitor ??
        (uptimeCfg === undefined
          ? undefined
          : createKumaClient({
              baseUrl: uptimeCfg.baseUrl,
              slug: uptimeCfg.slug,
              timeoutMs: uptimeCfg.timeoutMs,
              bypassProxy: uptimeCfg.bypassProxy,
              timers,
              log: input.log,
            })));

  const stagingRoot =
    objectStore === undefined
      ? undefined
      : (input.drExtension?.stagingRoot ?? drCfg?.stagingRoot ?? join(input.dataDir, "dr-staging"));

  const tuning: Partial<DrTuning> = {
    ...(drCfg === undefined
      ? {}
      : { keepCopies: drCfg.keepCopies, staleThresholdHours: drCfg.staleThresholdHours }),
    ...(uptimeCfg === undefined
      ? {}
      : { uptimeCacheTtlMs: uptimeCfg.cacheTtlMs, uptimeStaleTtlMs: uptimeCfg.staleTtlMs }),
    ...input.drExtension?.tuning,
  };

  const mod = createDrExtensionModule({
    db: input.db,
    eventLog: parts.eventLog,
    listLatestRetainedArtifacts: () => parts.backup.service.listLatestRetainedArtifacts(),
    projectExists: async (projectId) =>
      (await parts.projects.service.slugOf(projectId)) !== undefined,
    servers: {
      connectionOf: parts.servers.service.connectionOf,
      factsOf: parts.servers.service.factsOf,
    },
    executor: input.drExtension?.executor ?? parts.backupExecutor,
    ...(objectStore === undefined ? {} : { objectStore }),
    ...(uptimeMonitor === undefined ? {} : { uptimeMonitor }),
    ...(stagingRoot === undefined ? {} : { stagingRoot }),
    ...(input.drExtension?.repo === undefined ? {} : { repo: input.drExtension.repo }),
    timers,
    tuning,
    log: input.log,
    ...clock,
  });

  await mod.service.reconcileAtBoot();
  return mod;
}

/** 仅在 DR 已启用时由 main.ts 调用，建 0700 暂存根目录；未启用绝不调用（规格 DR-06）。 */
export async function ensureDrStagingRoot(root: string): Promise<void> {
  try {
    await ensureStagingRoot(root);
  } catch (err) {
    throw new Error(`异地容灾暂存根目录建不出来（DR_STAGING_ROOT=${root}）`, { cause: err });
  }
}
