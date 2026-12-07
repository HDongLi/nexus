import {
  createBackupModule,
  createFakeBackupServer,
  ensureRegistryBackupDir,
  type BackupDeps,
  type BackupModule,
  type BackupRepo,
  type BackupTuning,
  type RegistrySnapshotWriter,
} from "@nexus/backup";
import type { Db } from "@nexus/db";
import type { DeployModule } from "@nexus/deploy";
import type { EventLog } from "@nexus/event-log";
import { projectRepoPath, type ProjectsModule } from "@nexus/projects";
import type { Executor, ServersModule } from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import { join } from "node:path";
import type { Logger } from "pino";

/**
 * 备份编排模块的组合根接线（设计 P3「模块边界与依赖方向」）。
 * 这里只有装配，没有业务：只读依赖 deploy / servers / projects 的出口与 eventLog，
 * 并向组合根交出 backup.service.backupSummaryOf 供 wireDataMap 的 BackupSource 槽位注入。
 */

export interface BackupOptions {
  executor?: Executor;
  repo?: BackupRepo;
  timers?: Timers;
  tuning?: Partial<BackupTuning>;
  backupRoot?: string;
  databaseUrl?: string;
  registryWriter?: RegistrySnapshotWriter;
}

export interface BackupWiringInput {
  db: Db;
  log: Logger;
  projectsRoot: string;
  dataDir: string;
  backupRoot?: string | undefined;
  databaseUrl?: string | undefined;
  serversExecutor?: "ssh" | "fake" | undefined;
  git: BackupDeps["git"];
  now?: () => Date;
  backup?: BackupOptions;
}

/**
 * 解析备份与异地容灾共享的远端执行器（设计 P6 §2.7，2026-12-07）：
 * SERVERS_EXECUTOR=fake 时构造同一份 createFakeBackupServer 执行器，使 backup 写入与 dr-extension 拉取共享确定性字节。
 */
export function resolveBackupExecutor(
  input: Pick<BackupWiringInput, "serversExecutor" | "dataDir" | "now" | "backup">,
  baseExecutor: Executor,
): Executor {
  if (input.backup?.executor !== undefined) return input.backup.executor;
  if (input.serversExecutor !== "fake") return baseExecutor;
  const clock = input.now === undefined ? {} : { now: input.now };
  return createFakeBackupServer({
    base: baseExecutor,
    worldFile: join(input.dataDir, "backup", "fake-backup.json"),
    ...clock,
  }).executor;
}

export function wireBackup(
  input: BackupWiringInput,
  parts: {
    servers: ServersModule;
    projects: ProjectsModule;
    deploy: DeployModule;
    eventLog: EventLog;
    executor?: Executor;
  },
): BackupModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const backupRoot = input.backup?.backupRoot ?? input.backupRoot ?? join(input.dataDir, "backups");
  const databaseUrl = input.backup?.databaseUrl ?? input.databaseUrl;

  return createBackupModule({
    db: input.db,
    eventLog: parts.eventLog,
    allBindings: () => parts.deploy.service.listAllBindings(),
    projectExists: async (projectId) =>
      (await parts.projects.service.slugOf(projectId)) !== undefined,
    servers: {
      connectionOf: parts.servers.service.connectionOf,
      factsOf: parts.servers.service.factsOf,
    },
    executor: parts.executor ?? resolveBackupExecutor(input, parts.servers.executor),
    git: input.git,
    repoPathOf: (projectId) => projectRepoPath(input.projectsRoot, projectId),
    backupRoot,
    ...(databaseUrl === undefined ? {} : { databaseUrl }),
    ...(input.backup?.registryWriter === undefined
      ? {}
      : { registryWriter: input.backup.registryWriter }),
    timers: input.backup?.timers ?? createRealTimers(),
    ...(input.backup?.repo === undefined ? {} : { repo: input.backup.repo }),
    ...(input.backup?.tuning === undefined ? {} : { tuning: input.backup.tuning }),
    log: input.log,
    ...clock,
  });
}

/** 启动前确保本机备份目录 `<BACKUP_ROOT>/registry` 可建且权限为 0700（同 ensureDataJobsRoot）。 */
export async function ensureBackupRoot(root: string): Promise<void> {
  try {
    await ensureRegistryBackupDir(root);
  } catch (err) {
    throw new Error(`本机备份根目录建不出来（BACKUP_ROOT=${root}）`, { cause: err });
  }
}
