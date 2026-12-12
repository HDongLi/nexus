import {
  createMcpGatewayCatalogRepo,
  type GlobalServerPatch,
  type GlobalSkillPatch,
  type McpGatewayCatalogRepo,
} from "./repo-catalog.ts";
import {
  createMcpGatewayProjectsRepo,
  type McpGatewayProjectsRepo,
  type ProjectServerPatch,
  type ProjectSkillPatch,
} from "./repo-projects.ts";
import {
  createMcpGatewayTokensRepo,
  type GatewayTokenUsageUpdate,
  type McpGatewayTokensRepo,
} from "./repo-tokens.ts";

/**
 * 模块仓储统一聚合出口（2026-12-11 T-0127，设计 §6.1）。
 */

export type {
  GatewayTokenUsageUpdate,
  GlobalServerPatch,
  GlobalSkillPatch,
  McpGatewayCatalogRepo,
  McpGatewayProjectsRepo,
  McpGatewayTokensRepo,
  ProjectServerPatch,
  ProjectSkillPatch,
};

export interface McpGatewayRepo {
  readonly catalog: McpGatewayCatalogRepo;
  readonly projects: McpGatewayProjectsRepo;
  readonly tokens: McpGatewayTokensRepo;
}

export function createMcpGatewayRepo(): McpGatewayRepo {
  return {
    catalog: createMcpGatewayCatalogRepo(),
    projects: createMcpGatewayProjectsRepo(),
    tokens: createMcpGatewayTokensRepo(),
  };
}
