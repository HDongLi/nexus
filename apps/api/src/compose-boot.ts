import type { BackupModule } from "@nexus/backup";
import type { CyberneticsModule } from "@nexus/cybernetics";
import type { DataJobsModule } from "@nexus/data-jobs";
import type { DataMapModule } from "@nexus/data-map";
import type { DeployModule } from "@nexus/deploy";
import type { DrExtensionModule } from "@nexus/dr-extension";
import type { EventLog } from "@nexus/event-log";
import type { FeedbackModule } from "@nexus/feedback";
import type { IdentityModule } from "@nexus/identity";
import type { InspectionModule } from "@nexus/inspection";
import type { LiteratureModule } from "@nexus/literature";
import type { PreviewRelayModule } from "@nexus/preview-relay";
import type { ProjectDocsModule } from "@nexus/project-docs";
import { createGitRunner, type ProjectsModule } from "@nexus/projects";
import type { QueueModule } from "@nexus/queue";
import {
  createFakeExecutor,
  createServersModule,
  createSshExecutor,
  type ServersModule,
} from "@nexus/servers";
import type { SessionsModule } from "@nexus/sessions";
import type { StalkerModule } from "@nexus/stalker-module";
import { createRealTimers } from "@nexus/timers";
import { resolveBackupExecutor, wireBackup } from "./backup-module.ts";
import type { ComposeInput } from "./compose-types.ts";
import { wireDataMap } from "./data-map-module.ts";
import { sshKnownHostsFile } from "./deploy-key.ts";
import { wireDeploy } from "./deploy-module.ts";
import { wireDrExtension } from "./dr-extension-module.ts";

/**
 * 组合根启动对账、后台循环起动与运维模块装配辅助（2026-12-07 随设计 D2 从 compose.ts 拆出，守住 400 行红线）。
 * 严守部署面隔离（PA-24、PR-18）：开发面循环与 previewRelay 仅在非 prod 模式下启动。
 */

export interface CoreDevBootModules {
  inspection: InspectionModule;
  sessions: SessionsModule;
  queue: QueueModule;
  feedback: FeedbackModule;
  stalker: StalkerModule;
  literature: LiteratureModule;
  cybernetics: CyberneticsModule;
}

export async function bootCoreDevModules(mods: CoreDevBootModules): Promise<void> {
  await mods.inspection.service.start();
  await mods.sessions.service.seedAssistantsAtBoot();
  await mods.sessions.service.reconcileAtBoot();
  await mods.sessions.service.runAttachmentCleanup();
  mods.sessions.service.startAttachmentCleanupTimer();
  await mods.queue.service.reconcileAtBoot();
  await mods.feedback.service.reconcileAtBoot();
  await mods.stalker.service.start();
  await mods.literature.service.start();
  await mods.cybernetics.service.start();
  mods.queue.service.wake();
}

export async function wireAndBootOpsModules(
  isProdFace: boolean,
  input: ComposeInput,
  parts: {
    identity: IdentityModule;
    projects: ProjectsModule;
    eventLog: EventLog;
    dataJobsOf: () => DataJobsModule | undefined;
  },
): Promise<{
  servers: ServersModule;
  deploy: DeployModule;
  backup: BackupModule;
  drExtension: DrExtensionModule;
  dataMap: DataMapModule;
}> {
  const clock = input.now === undefined ? {} : { now: input.now };
  const git = input.projects?.git ?? createGitRunner();
  const servers = createServersModule({
    db: input.db,
    eventLog: parts.eventLog,
    groupExists: input.servers?.groupExists ?? parts.identity.service.groupExists,
    executor:
      input.servers?.executor ??
      (input.serversExecutor === "fake"
        ? createFakeExecutor(clock).executor
        : createSshExecutor({
            keyFile: input.deployKeyFile,
            knownHostsFile: sshKnownHostsFile(input.dataDir),
          })),
    timers: input.servers?.timers ?? createRealTimers(),
    ...(input.servers?.canSee === undefined ? {} : { canSee: input.servers.canSee }),
    ...(input.servers?.repo === undefined ? {} : { repo: input.servers.repo }),
    ...(input.servers?.tuning === undefined ? {} : { tuning: input.servers.tuning }),
    log: input.log,
    ...clock,
  });
  if (!isProdFace) await servers.service.startKeepalive();

  let dataMapRef: DataMapModule | undefined;
  const deploy = wireDeploy(
    {
      db: input.db,
      log: input.log,
      projectsRoot: input.projectsRoot,
      dataDir: input.dataDir,
      serversExecutor: input.serversExecutor,
      git,
      ...clock,
      deploy: {
        ...input.deploy,
        onReleaseSucceeded:
          input.deploy?.onReleaseSucceeded === null
            ? undefined
            : (input.deploy?.onReleaseSucceeded ??
              ((released) => void dataMapRef?.service.onReleaseSucceeded(released))),
      },
    },
    { servers, projects: parts.projects, eventLog: parts.eventLog, dataJobsOf: parts.dataJobsOf },
  );
  if (!isProdFace) {
    await deploy.service.reconcileAtBoot();
    await deploy.service.start();
  }

  const backupExecutor = resolveBackupExecutor(input, servers.executor);
  const backup = wireBackup(
    {
      db: input.db,
      log: input.log,
      projectsRoot: input.projectsRoot,
      dataDir: input.dataDir,
      backupRoot: input.backupRoot,
      databaseUrl: input.databaseUrl,
      serversExecutor: input.serversExecutor,
      git,
      ...clock,
      ...(input.backup === undefined ? {} : { backup: input.backup }),
    },
    {
      servers,
      projects: parts.projects,
      deploy,
      eventLog: parts.eventLog,
      executor: backupExecutor,
    },
  );
  await backup.service.reconcileAtBoot();
  backup.service.start();

  const drExtension = await wireDrExtension(input, {
    backup,
    servers,
    projects: parts.projects,
    eventLog: parts.eventLog,
    backupExecutor,
  });

  const dataMap = wireDataMap(
    {
      db: input.db,
      log: input.log,
      projectsRoot: input.projectsRoot,
      dataDir: input.dataDir,
      serversExecutor: input.serversExecutor,
      git,
      ...clock,
      dataMap: {
        ...input.dataMap,
        // 测试显式传 backup: null 模拟未接入备份，传桩则用桩；未传时默认接真实备份模块（DM-50、BK-14）。
        backup:
          input.dataMap?.backup === null
            ? undefined
            : (input.dataMap?.backup ?? ((q) => backup.service.backupSummaryOf(q))),
      },
    },
    { servers, projects: parts.projects, deploy },
  );
  dataMapRef = dataMap;
  await dataMap.service.start();

  return { servers, deploy, backup, drExtension, dataMap };
}

export async function bootDevDocsAndPreview(mods: {
  projectDocs: ProjectDocsModule;
  previewRelay: PreviewRelayModule;
}): Promise<void> {
  await mods.projectDocs.service.sweeper.sweepNow();
  mods.projectDocs.service.sweeper.start();
  // 服务端开发预览对账与 60 秒空闲清扫仅在非 prod 模式启动（PR-16、PR-18）。
  await mods.previewRelay.service.reconcileAtBoot();
  mods.previewRelay.service.startReaper();
}
