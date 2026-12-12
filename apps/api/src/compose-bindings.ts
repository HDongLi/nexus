import { agentTopologyContract, type AgentTopologyModule } from "@nexus/agent-topology";
import { aiGatewayContract, type AiGatewayModule } from "@nexus/ai-gateway";
import { appTasksContract, type AppTasksModule } from "@nexus/app-tasks";
import { backupContract, type BackupModule } from "@nexus/backup";
import { batchDispatchContract, type BatchDispatchModule } from "@nexus/batch-dispatch";
import { cyberneticsContract, type CyberneticsModule } from "@nexus/cybernetics";
import { dataJobsContract, type DataJobsModule } from "@nexus/data-jobs";
import { dataMapContract, type DataMapModule } from "@nexus/data-map";
import { deployContract, type DeployModule } from "@nexus/deploy";
import { drExtensionContract, type DrExtensionModule } from "@nexus/dr-extension";
import { faceBridgeContract, type FaceBridgeModule } from "@nexus/face-bridge";
import { feedbackContract, type FeedbackModule } from "@nexus/feedback";
import { hallContract, type HallModule } from "@nexus/hall";
import { identityContract, type FaceMode, type IdentityModule } from "@nexus/identity";
import { inspectionContract, type InspectionModule } from "@nexus/inspection";
import { literatureContract, type LiteratureModule } from "@nexus/literature";
import { mcpGatewayContract, type McpGatewayModule } from "@nexus/mcp-gateway";
import { ontologyContract, type OntologyModule } from "@nexus/ontology-module";
import { portalContract, type PortalModule } from "@nexus/portal";
import { previewRelayContract, type PreviewRelayModule } from "@nexus/preview-relay";
import { projectDocsContract, type ProjectDocsModule } from "@nexus/project-docs";
import { projectsContract, type ProjectsModule } from "@nexus/projects";
import { queueContract, type QueueModule } from "@nexus/queue";
import { serversContract, type ServersModule } from "@nexus/servers";
import { sessionsContract, type SessionsModule } from "@nexus/sessions";
import { stalkerContract, type StalkerModule } from "@nexus/stalker-module";
import { systemContract, type SystemModule } from "@nexus/system";
import type { Logger } from "pino";
import { createApp } from "./app.ts";
import { createGitTokenVerifier } from "./http/git-token-verifier.ts";
import { createIdentityVerifier } from "./http/identity-verifier.ts";

/**
 * 组合根的路由面装填辅助（2026-12-07 rebase 拆出，守住 compose.ts ≤ 400 行并为后续模块留出余量）。
 * 按 NEXUS_FACE_MODE 决定挂载全量还是仅挂载生产面路由（规格 PA-24）：
 * system、identity、只读 projects、非 acceptFeedback 的 feedback、dataJobs、backup、dataMap、portal、aiGateway
 * 在 all 与 prod 模式均挂载；sessions、queue、servers、deploy、inspection、projectDocs 与 /git/* 在 prod 下屏蔽。
 */

/** 生产面（NEXUS_FACE_MODE=prod）下保留的工程纯库表只读与工程级/组级访问授权操作（PA-24；2026-12-10 T-0115 设计 2A §5.1）。 */
const PROD_PROJECT_OPS = new Set([
  "listProjects",
  "getGroupProjects",
  "setGroupProjects",
  "listAdministeredProjects",
  "getProjectAdmins",
  "setProjectAdmins",
  "getProjectAccess",
  "setProjectAccess",
]);

/** 纯粹开发面（NEXUS_FACE_MODE=dev）屏蔽的生产访问控制与门户管理操作（2026-12-10 T-0115 设计 2A §5.1、§6.1）。 */
const DEV_EXCLUDED_PROJECT_OPS = new Set(["getProjectAccess", "setProjectAccess"]);
const DEV_EXCLUDED_PORTAL_OPS = new Set([
  "listProdAdminApps",
  "upsertPortalAppEntry",
  "resetPortalAppEntry",
]);

/** 跨面协同桥按部署面挂载的操作集（2026-12-10 T-0117 / T-0121 设计 2B §5.1 & 设计 3B §4.3）。 */
const PROD_BRIDGE_OPS = new Set([
  "getBridgeStatus",
  "createBridgeSsoTicket",
  "writebackBridgeFeedbackM2m",
  "applyBridgeAiGatewayRouteM2m",
]);
const DEV_BRIDGE_OPS = new Set([
  "getBridgeStatus",
  "exchangeBridgeSsoTicket",
  "listBridgeSyncedUsers",
  "listBridgeAiGatewayNodes",
  "syncBridgeRosterM2m",
  "issueBridgeTicketM2m",
  "forwardBridgeFeedbackM2m",
  "syncBridgeAiGatewayTelemetryM2m",
]);

export interface MountAppModules {
  system: SystemModule;
  identity: IdentityModule;
  projects: ProjectsModule;
  sessions: SessionsModule;
  queue: QueueModule;
  appTasks: AppTasksModule;
  batchDispatch: BatchDispatchModule;
  servers: ServersModule;
  deploy: DeployModule;
  inspection: InspectionModule;
  aiGateway: AiGatewayModule;
  feedback: FeedbackModule;
  faceBridge: FaceBridgeModule;
  stalker: StalkerModule;
  literature: LiteratureModule;
  mcpGateway: McpGatewayModule;
  cybernetics: CyberneticsModule;
  ontology: OntologyModule;
  hall: HallModule;
  agentTopology: AgentTopologyModule;
  projectDocs: ProjectDocsModule;
  previewRelay: PreviewRelayModule;
  dataJobs: DataJobsModule;
  backup: BackupModule;
  drExtension: DrExtensionModule;
  dataMap: DataMapModule;
  portal: PortalModule;
}

export function mountComposedApp(
  options: {
    log: Logger;
    publicOrigin?: string | undefined;
    faceMode?: FaceMode | undefined;
    isProdFace?: boolean | undefined;
  },
  mods: MountAppModules,
): ReturnType<typeof createApp>["app"] {
  const mode: FaceMode = options.faceMode ?? (options.isProdFace ? "prod" : "all");
  const isProdFace = mode === "prod";
  const isDevFace = mode === "dev";
  const projectBindings = isProdFace
    ? mods.projects.bindings.filter((binding) =>
        PROD_PROJECT_OPS.has(binding.route.operationId ?? ""),
      )
    : isDevFace
      ? mods.projects.bindings.filter(
          (binding) => !DEV_EXCLUDED_PROJECT_OPS.has(binding.route.operationId ?? ""),
        )
      : mods.projects.bindings;
  const portalBindings = isDevFace
    ? mods.portal.bindings.filter(
        (binding) => !DEV_EXCLUDED_PORTAL_OPS.has(binding.route.operationId ?? ""),
      )
    : mods.portal.bindings;
  const feedbackBindings = isProdFace
    ? mods.feedback.bindings.filter((binding) => binding.route.operationId !== "acceptFeedback")
    : mods.feedback.bindings;
  const faceBridgeBindings = isProdFace
    ? mods.faceBridge.bindings.filter((binding) =>
        PROD_BRIDGE_OPS.has(binding.route.operationId ?? ""),
      )
    : isDevFace
      ? mods.faceBridge.bindings.filter((binding) =>
          DEV_BRIDGE_OPS.has(binding.route.operationId ?? ""),
        )
      : mods.faceBridge.bindings;
  // 定制扩展路由按能力显隐：capabilities 常挂，DR 与 Uptime 仅在对应能力启用时挂载（规格 DR-07）。
  const drExtensionBindings = [
    ...mods.drExtension.capabilitiesBindings,
    ...(mods.drExtension.capabilities.dr.enabled ? mods.drExtension.drBindings : []),
    ...(mods.drExtension.capabilities.uptime.enabled ? mods.drExtension.uptimeBindings : []),
  ];

  const { app } = createApp({
    log: options.log,
    modules: [
      { name: systemContract.name, bindings: mods.system.bindings },
      { name: identityContract.name, bindings: mods.identity.bindings },
      { name: projectsContract.name, bindings: projectBindings },
      { name: feedbackContract.name, bindings: feedbackBindings },
      { name: faceBridgeContract.name, bindings: faceBridgeBindings },
      // 两族路由都绑在数据工单模块的 bindings 里：页面一族在 /api/v1 下，兼容面九条在 /api/datajobs 下（三道闸另挂）。
      { name: dataJobsContract.name, bindings: mods.dataJobs.bindings },
      { name: backupContract.name, bindings: mods.backup.bindings },
      { name: drExtensionContract.name, bindings: drExtensionBindings },
      { name: dataMapContract.name, bindings: mods.dataMap.bindings },
      { name: portalContract.name, bindings: portalBindings },
      { name: aiGatewayContract.name, bindings: mods.aiGateway.bindings },
      { name: hallContract.name, bindings: mods.hall.bindings },
      ...(isProdFace
        ? []
        : [
            { name: sessionsContract.name, bindings: mods.sessions.bindings },
            { name: queueContract.name, bindings: mods.queue.bindings },
            { name: appTasksContract.name, bindings: mods.appTasks.bindings },
            { name: batchDispatchContract.name, bindings: mods.batchDispatch.bindings },
            { name: serversContract.name, bindings: mods.servers.bindings },
            { name: deployContract.name, bindings: mods.deploy.bindings },
            { name: inspectionContract.name, bindings: mods.inspection.bindings },
            { name: stalkerContract.name, bindings: mods.stalker.bindings },
            { name: literatureContract.name, bindings: mods.literature.bindings },
            { name: mcpGatewayContract.name, bindings: mods.mcpGateway.bindings },
            { name: cyberneticsContract.name, bindings: mods.cybernetics.bindings },
            { name: ontologyContract.name, bindings: mods.ontology.bindings },
            { name: agentTopologyContract.name, bindings: mods.agentTopology.bindings },
            { name: projectDocsContract.name, bindings: mods.projectDocs.bindings },
            { name: previewRelayContract.name, bindings: mods.previewRelay.bindings },
          ]),
    ],
    verify: createIdentityVerifier(mods.identity),
    publicOrigin: options.publicOrigin,
    aiGatewayRelayGuard: mods.aiGateway.relayGuard,
    faceBridgeM2mGuard: mods.faceBridge.m2mGuard,
    ...(isProdFace
      ? {}
      : {
          appTasksSubmitGuard: mods.appTasks.submitGuard,
          literatureIngestGuard: mods.literature.ingestGuard,
          mcpGatewayRpcGuard: mods.mcpGateway.rpcGuard,
        }),
    // prod 模式不挂载 /git/* 与 /preview/*（PA-24、PR-18）；其余模式挂载。
    ...(isProdFace
      ? {}
      : {
          git: {
            verify: createGitTokenVerifier(mods.identity),
            handle: (c) => mods.projects.git.handle(c),
          },
          preview: mods.previewRelay.httpProxy,
        }),
  });
  return app;
}
