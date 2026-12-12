import { agentTopologyContract } from "@nexus/agent-topology";
import { aiGatewayContract, aiGatewayRelayContract } from "@nexus/ai-gateway";
import { appTasksContract, appTasksSubmitContract } from "@nexus/app-tasks";
import { backupContract } from "@nexus/backup";
import { batchDispatchContract } from "@nexus/batch-dispatch";
import { cyberneticsContract } from "@nexus/cybernetics";
import { dataMapContract } from "@nexus/data-map";
import { drExtensionContract } from "@nexus/dr-extension";
import { faceBridgeContract } from "@nexus/face-bridge";
import { hallContract } from "@nexus/hall";
import { identityContract, prodAuthCompatContract, prodAuthContract } from "@nexus/identity";
import { inspectionContract } from "@nexus/inspection";
import { feedbackContract } from "@nexus/feedback";
import { literatureContract, literatureIngestContract } from "@nexus/literature";
import { mcpGatewayContract, mcpGatewayRpcContract } from "@nexus/mcp-gateway";
import { ontologyContract } from "@nexus/ontology-module";
import { projectDocsContract } from "@nexus/project-docs";
import { queueContract } from "@nexus/queue";
import { projectsContract } from "@nexus/projects";
import { serversContract } from "@nexus/servers";
import { sessionsContract } from "@nexus/sessions";
import { stalkerContract } from "@nexus/stalker-module";
import { systemContract } from "@nexus/system";
import { dataJobsCompatContract, dataJobsContract } from "@nexus/data-jobs";
import { deployContract } from "@nexus/deploy";
import { portalContract } from "@nexus/portal";
import { previewRelayContract } from "@nexus/preview-relay";
import type { ApiInfo, ContractSource } from "./contract.ts";
import { docContract } from "./http/doc-route.ts";
import { VERSION } from "./version.ts";

/** 全平台的契约由哪些模块的声明组成。加一个模块，就在这里加一行。 */
export function contractSources(): ContractSource[] {
  return [
    systemContract,
    identityContract,
    prodAuthContract,
    prodAuthCompatContract,
    projectsContract,
    sessionsContract,
    queueContract,
    appTasksContract,
    appTasksSubmitContract,
    batchDispatchContract,
    serversContract,
    deployContract,
    backupContract,
    drExtensionContract,
    dataMapContract,
    portalContract,
    inspectionContract,
    aiGatewayContract,
    aiGatewayRelayContract,
    feedbackContract,
    faceBridgeContract,
    hallContract,
    stalkerContract,
    literatureContract,
    literatureIngestContract,
    mcpGatewayContract,
    mcpGatewayRpcContract,
    cyberneticsContract,
    ontologyContract,
    agentTopologyContract,
    projectDocsContract,
    previewRelayContract,
    dataJobsContract,
    dataJobsCompatContract,
    docContract,
  ];
}

export const API_INFO: ApiInfo = { title: "nexus API", version: VERSION };
