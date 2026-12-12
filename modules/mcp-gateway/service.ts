import {
  createGlobalMcpServer,
  createGlobalSkill,
  deleteGlobalMcpServer,
  deleteGlobalSkill,
  getCatalog,
  updateGlobalMcpServer,
  updateGlobalSkill,
} from "./catalog.ts";
import {
  getProjectCapabilities,
  resolveEffectiveCapabilities,
  resolveOpenhandsCapabilities,
  setProjectBindings,
} from "./project-capabilities.ts";
import {
  createProjectMcpServer,
  deleteProjectMcpServer,
  updateProjectMcpServer,
} from "./project-servers.ts";
import { createProjectSkill, deleteProjectSkill, updateProjectSkill } from "./project-skills.ts";
import { dispatchMcpGatewayRpc, type McpRpcDispatchResult } from "./rpc-proxy.ts";
import type {
  CreateGlobalMcpServerInput,
  CreateMcpGatewayTokenInput,
  CreateProjectMcpServerInput,
  CreateSkillInput,
  EffectiveCapabilitiesShape,
  GlobalMcpServerShape,
  GlobalSkillShape,
  McpGatewayTokenShape,
  McpJsonRpcRequest,
  ProjectCapabilitiesShape,
  ProjectMcpServerShape,
  ProjectSkillShape,
  SetProjectBindingsInput,
  UpdateGlobalMcpServerInput,
  UpdateProjectMcpServerInput,
  UpdateSkillInput,
} from "./schemas.ts";
import type {
  Caller,
  McpGatewayContext,
  McpGatewayTuning,
  OpenhandsGatewayCapabilities,
} from "./shared.ts";
import {
  authenticateRpcToken,
  createMcpGatewayToken,
  listMcpGatewayTokens,
  revokeMcpGatewayToken,
  type AuthenticatedGatewayToken,
  type RpcTokenAuthOutcome,
} from "./token-service.ts";

/**
 * 统一 Skill & MCP 反向代理安全网关服务门面（2026-12-11 T-0127，设计 §6.1；严守 service.ts ≤ 300 行铁律）。
 */

export type { AuthenticatedGatewayToken, McpRpcDispatchResult, RpcTokenAuthOutcome };

export interface McpGatewayService {
  readonly tuning: Readonly<McpGatewayTuning>;

  getCatalog(
    caller: Caller,
  ): Promise<{ skills: GlobalSkillShape[]; servers: GlobalMcpServerShape[] }>;
  createGlobalSkill(
    actorId: string,
    input: CreateSkillInput,
    traceId?: string,
  ): Promise<GlobalSkillShape>;
  updateGlobalSkill(
    actorId: string,
    skillId: string,
    patch: UpdateSkillInput,
    traceId?: string,
  ): Promise<GlobalSkillShape>;
  deleteGlobalSkill(actorId: string, skillId: string, traceId?: string): Promise<{ ok: true }>;
  createGlobalMcpServer(
    actorId: string,
    input: CreateGlobalMcpServerInput,
    traceId?: string,
  ): Promise<GlobalMcpServerShape>;
  updateGlobalMcpServer(
    actorId: string,
    serverId: string,
    patch: UpdateGlobalMcpServerInput,
    traceId?: string,
  ): Promise<GlobalMcpServerShape>;
  deleteGlobalMcpServer(actorId: string, serverId: string, traceId?: string): Promise<{ ok: true }>;

  getProjectCapabilities(caller: Caller, projectId: string): Promise<ProjectCapabilitiesShape>;
  setProjectBindings(
    caller: Caller,
    projectId: string,
    input: SetProjectBindingsInput,
    traceId?: string,
  ): Promise<ProjectCapabilitiesShape>;
  createProjectSkill(
    caller: Caller,
    projectId: string,
    input: CreateSkillInput,
    traceId?: string,
  ): Promise<ProjectSkillShape>;
  updateProjectSkill(
    caller: Caller,
    projectId: string,
    skillId: string,
    patch: UpdateSkillInput,
    traceId?: string,
  ): Promise<ProjectSkillShape>;
  deleteProjectSkill(
    caller: Caller,
    projectId: string,
    skillId: string,
    traceId?: string,
  ): Promise<{ ok: true }>;
  createProjectMcpServer(
    caller: Caller,
    projectId: string,
    input: CreateProjectMcpServerInput,
    traceId?: string,
  ): Promise<ProjectMcpServerShape>;
  updateProjectMcpServer(
    caller: Caller,
    projectId: string,
    serverId: string,
    patch: UpdateProjectMcpServerInput,
    traceId?: string,
  ): Promise<ProjectMcpServerShape>;
  deleteProjectMcpServer(
    caller: Caller,
    projectId: string,
    serverId: string,
    traceId?: string,
  ): Promise<{ ok: true }>;

  listTokens(caller: Caller, projectId: string): Promise<McpGatewayTokenShape[]>;
  createToken(
    caller: Caller,
    projectId: string,
    input: CreateMcpGatewayTokenInput,
    traceId?: string,
  ): Promise<{ token: McpGatewayTokenShape; secret: string }>;
  revokeToken(
    caller: Caller,
    projectId: string,
    tokenId: string,
    traceId?: string,
  ): Promise<{ ok: true }>;

  resolveEffectiveCapabilities(projectId: string): Promise<EffectiveCapabilitiesShape>;
  resolveOpenhandsCapabilities(projectId: string): Promise<OpenhandsGatewayCapabilities>;

  authenticateRpcToken(authorization: string | undefined): Promise<RpcTokenAuthOutcome>;
  dispatchRpc(
    auth: AuthenticatedGatewayToken,
    req: McpJsonRpcRequest,
    traceId?: string,
  ): Promise<McpRpcDispatchResult>;
}

export function createMcpGatewayService(ctx: McpGatewayContext): McpGatewayService {
  return {
    tuning: ctx.deps.tuning,
    getCatalog: (caller) => getCatalog(ctx, caller),
    createGlobalSkill: (actorId, input, traceId) => createGlobalSkill(ctx, actorId, input, traceId),
    updateGlobalSkill: (actorId, id, patch, traceId) =>
      updateGlobalSkill(ctx, actorId, id, patch, traceId),
    deleteGlobalSkill: (actorId, id, traceId) => deleteGlobalSkill(ctx, actorId, id, traceId),
    createGlobalMcpServer: (actorId, input, traceId) =>
      createGlobalMcpServer(ctx, actorId, input, traceId),
    updateGlobalMcpServer: (actorId, id, patch, traceId) =>
      updateGlobalMcpServer(ctx, actorId, id, patch, traceId),
    deleteGlobalMcpServer: (actorId, id, traceId) =>
      deleteGlobalMcpServer(ctx, actorId, id, traceId),

    getProjectCapabilities: (caller, projectId) => getProjectCapabilities(ctx, caller, projectId),
    setProjectBindings: (caller, projectId, input, traceId) =>
      setProjectBindings(ctx, caller, projectId, input, traceId),
    createProjectSkill: (caller, projectId, input, traceId) =>
      createProjectSkill(ctx, caller, projectId, input, traceId),
    updateProjectSkill: (caller, projectId, skillId, patch, traceId) =>
      updateProjectSkill(ctx, caller, projectId, skillId, patch, traceId),
    deleteProjectSkill: (caller, projectId, skillId, traceId) =>
      deleteProjectSkill(ctx, caller, projectId, skillId, traceId),
    createProjectMcpServer: (caller, projectId, input, traceId) =>
      createProjectMcpServer(ctx, caller, projectId, input, traceId),
    updateProjectMcpServer: (caller, projectId, serverId, patch, traceId) =>
      updateProjectMcpServer(ctx, caller, projectId, serverId, patch, traceId),
    deleteProjectMcpServer: (caller, projectId, serverId, traceId) =>
      deleteProjectMcpServer(ctx, caller, projectId, serverId, traceId),

    listTokens: (caller, projectId) => listMcpGatewayTokens(ctx, caller, projectId),
    createToken: (caller, projectId, input, traceId) =>
      createMcpGatewayToken(ctx, caller, projectId, input, traceId),
    revokeToken: (caller, projectId, tokenId, traceId) =>
      revokeMcpGatewayToken(ctx, caller, projectId, tokenId, traceId),

    resolveEffectiveCapabilities: (projectId) => resolveEffectiveCapabilities(ctx, projectId),
    resolveOpenhandsCapabilities: (projectId) => resolveOpenhandsCapabilities(ctx, projectId),

    authenticateRpcToken: (authorization) => authenticateRpcToken(ctx, authorization),
    dispatchRpc: (auth, req, traceId) => dispatchMcpGatewayRpc(ctx, auth, req, traceId),
  };
}
