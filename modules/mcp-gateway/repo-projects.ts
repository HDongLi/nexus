import type { Executor, Tx } from "@nexus/db";
import type { OntologyObjectType, OntologyToolMutability } from "@nexus/ontology";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  mcpGatewayGlobalServers,
  mcpGatewayGlobalSkills,
  mcpGatewayProjectServers,
  mcpGatewayProjectSkills,
  mcpGatewayServerBindings,
  mcpGatewaySkillBindings,
  type GlobalServerRow,
  type GlobalSkillRow,
  type NewProjectServerRow,
  type NewProjectSkillRow,
  type ProjectServerRow,
  type ProjectSkillRow,
} from "./schema.ts";

/**
 * 工程专属 Skill / HTTP MCP 与全局能力绑定表仓储（2026-12-11 T-0127，设计 §1.2 & §2；铁律 4）。
 * 文件名严格匹配 /(repo|repo-[a-z0-9]+)\.ts$/。
 */

export interface ProjectSkillPatch {
  slug?: string;
  title?: string;
  description?: string;
  contentMarkdown?: string;
  mutability?: OntologyToolMutability;
  targetObjectTypes?: OntologyObjectType[];
  enabled?: boolean;
}

export interface ProjectServerPatch {
  slug?: string;
  title?: string;
  description?: string;
  url?: string;
  authHeaderName?: string;
  secretCipher?: string;
  secretMask?: string;
  mutability?: OntologyToolMutability;
  targetObjectTypes?: OntologyObjectType[];
  enabled?: boolean;
}

export interface McpGatewayProjectsRepo {
  listSkills(ex: Executor, projectId: string): Promise<ProjectSkillRow[]>;
  findSkillById(ex: Executor, id: string): Promise<ProjectSkillRow | undefined>;
  findSkillBySlugLower(
    ex: Executor,
    projectId: string,
    slugLower: string,
  ): Promise<ProjectSkillRow | undefined>;
  insertSkill(tx: Tx, row: NewProjectSkillRow): Promise<ProjectSkillRow>;
  updateSkill(
    tx: Tx,
    id: string,
    patch: ProjectSkillPatch,
    updatedAt: Date,
  ): Promise<ProjectSkillRow | undefined>;
  deleteSkill(tx: Tx, id: string): Promise<boolean>;

  listServers(ex: Executor, projectId: string): Promise<ProjectServerRow[]>;
  findServerById(ex: Executor, id: string): Promise<ProjectServerRow | undefined>;
  findServerBySlugLower(
    ex: Executor,
    projectId: string,
    slugLower: string,
  ): Promise<ProjectServerRow | undefined>;
  insertServer(tx: Tx, row: NewProjectServerRow): Promise<ProjectServerRow>;
  updateServer(
    tx: Tx,
    id: string,
    patch: ProjectServerPatch,
    updatedAt: Date,
  ): Promise<ProjectServerRow | undefined>;
  deleteServer(tx: Tx, id: string): Promise<boolean>;

  listBoundGlobalSkillIds(ex: Executor, projectId: string): Promise<string[]>;
  listBoundGlobalServerIds(ex: Executor, projectId: string): Promise<string[]>;
  listBoundGlobalSkills(ex: Executor, projectId: string): Promise<GlobalSkillRow[]>;
  listBoundGlobalServers(ex: Executor, projectId: string): Promise<GlobalServerRow[]>;
  replaceBindings(
    tx: Tx,
    input: {
      projectId: string;
      globalSkillIds: readonly string[];
      globalServerIds: readonly string[];
      actorId: string;
      at: Date;
    },
  ): Promise<void>;
}

export function createMcpGatewayProjectsRepo(): McpGatewayProjectsRepo {
  return {
    listSkills(ex, projectId) {
      return ex
        .select()
        .from(mcpGatewayProjectSkills)
        .where(eq(mcpGatewayProjectSkills.projectId, projectId))
        .orderBy(sql`lower(${mcpGatewayProjectSkills.slug})`, asc(mcpGatewayProjectSkills.id));
    },

    async findSkillById(ex, id) {
      const rows = await ex
        .select()
        .from(mcpGatewayProjectSkills)
        .where(eq(mcpGatewayProjectSkills.id, id));
      return rows[0];
    },

    async findSkillBySlugLower(ex, projectId, slugLower) {
      const rows = await ex
        .select()
        .from(mcpGatewayProjectSkills)
        .where(
          and(
            eq(mcpGatewayProjectSkills.projectId, projectId),
            eq(sql`lower(${mcpGatewayProjectSkills.slug})`, slugLower),
          ),
        );
      return rows[0];
    },

    async insertSkill(tx, row) {
      const rows = await tx.insert(mcpGatewayProjectSkills).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("工程专属 Skill 插入后未能读回");
      return created;
    },

    async updateSkill(tx, id, patch, updatedAt) {
      const rows = await tx
        .update(mcpGatewayProjectSkills)
        .set({ ...patch, updatedAt })
        .where(eq(mcpGatewayProjectSkills.id, id))
        .returning();
      return rows[0];
    },

    async deleteSkill(tx, id) {
      const rows = await tx
        .delete(mcpGatewayProjectSkills)
        .where(eq(mcpGatewayProjectSkills.id, id))
        .returning();
      return rows.length > 0;
    },

    listServers(ex, projectId) {
      return ex
        .select()
        .from(mcpGatewayProjectServers)
        .where(eq(mcpGatewayProjectServers.projectId, projectId))
        .orderBy(sql`lower(${mcpGatewayProjectServers.slug})`, asc(mcpGatewayProjectServers.id));
    },

    async findServerById(ex, id) {
      const rows = await ex
        .select()
        .from(mcpGatewayProjectServers)
        .where(eq(mcpGatewayProjectServers.id, id));
      return rows[0];
    },

    async findServerBySlugLower(ex, projectId, slugLower) {
      const rows = await ex
        .select()
        .from(mcpGatewayProjectServers)
        .where(
          and(
            eq(mcpGatewayProjectServers.projectId, projectId),
            eq(sql`lower(${mcpGatewayProjectServers.slug})`, slugLower),
          ),
        );
      return rows[0];
    },

    async insertServer(tx, row) {
      const rows = await tx.insert(mcpGatewayProjectServers).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("工程专属 MCP 服务插入后未能读回");
      return created;
    },

    async updateServer(tx, id, patch, updatedAt) {
      const rows = await tx
        .update(mcpGatewayProjectServers)
        .set({ ...patch, updatedAt })
        .where(eq(mcpGatewayProjectServers.id, id))
        .returning();
      return rows[0];
    },

    async deleteServer(tx, id) {
      const rows = await tx
        .delete(mcpGatewayProjectServers)
        .where(eq(mcpGatewayProjectServers.id, id))
        .returning();
      return rows.length > 0;
    },

    async listBoundGlobalSkillIds(ex, projectId) {
      const rows = await ex
        .select({ id: mcpGatewaySkillBindings.globalSkillId })
        .from(mcpGatewaySkillBindings)
        .where(eq(mcpGatewaySkillBindings.projectId, projectId))
        .orderBy(asc(mcpGatewaySkillBindings.globalSkillId));
      return rows.map((r) => r.id);
    },

    async listBoundGlobalServerIds(ex, projectId) {
      const rows = await ex
        .select({ id: mcpGatewayServerBindings.globalServerId })
        .from(mcpGatewayServerBindings)
        .where(eq(mcpGatewayServerBindings.projectId, projectId))
        .orderBy(asc(mcpGatewayServerBindings.globalServerId));
      return rows.map((r) => r.id);
    },

    async listBoundGlobalSkills(ex, projectId) {
      const rows = await ex
        .select({ skill: mcpGatewayGlobalSkills })
        .from(mcpGatewaySkillBindings)
        .innerJoin(
          mcpGatewayGlobalSkills,
          eq(mcpGatewaySkillBindings.globalSkillId, mcpGatewayGlobalSkills.id),
        )
        .where(eq(mcpGatewaySkillBindings.projectId, projectId))
        .orderBy(sql`lower(${mcpGatewayGlobalSkills.slug})`, asc(mcpGatewayGlobalSkills.id));
      return rows.map((r) => r.skill);
    },

    async listBoundGlobalServers(ex, projectId) {
      const rows = await ex
        .select({ server: mcpGatewayGlobalServers })
        .from(mcpGatewayServerBindings)
        .innerJoin(
          mcpGatewayGlobalServers,
          eq(mcpGatewayServerBindings.globalServerId, mcpGatewayGlobalServers.id),
        )
        .where(eq(mcpGatewayServerBindings.projectId, projectId))
        .orderBy(sql`lower(${mcpGatewayGlobalServers.slug})`, asc(mcpGatewayGlobalServers.id));
      return rows.map((r) => r.server);
    },

    async replaceBindings(tx, input) {
      await tx
        .delete(mcpGatewaySkillBindings)
        .where(eq(mcpGatewaySkillBindings.projectId, input.projectId));
      if (input.globalSkillIds.length > 0) {
        await tx.insert(mcpGatewaySkillBindings).values(
          input.globalSkillIds.map((globalSkillId) => ({
            projectId: input.projectId,
            globalSkillId,
            createdById: input.actorId,
            createdAt: input.at,
          })),
        );
      }
      await tx
        .delete(mcpGatewayServerBindings)
        .where(eq(mcpGatewayServerBindings.projectId, input.projectId));
      if (input.globalServerIds.length > 0) {
        await tx.insert(mcpGatewayServerBindings).values(
          input.globalServerIds.map((globalServerId) => ({
            projectId: input.projectId,
            globalServerId,
            createdById: input.actorId,
            createdAt: input.at,
          })),
        );
      }
    },
  };
}
