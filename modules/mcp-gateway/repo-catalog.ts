import type { Executor, Tx } from "@nexus/db";
import type { OntologyObjectType, OntologyToolMutability } from "@nexus/ontology";
import { asc, eq, inArray, sql } from "drizzle-orm";
import {
  mcpGatewayGlobalServers,
  mcpGatewayGlobalSkills,
  type GlobalServerRow,
  type GlobalSkillRow,
  type NewGlobalServerRow,
  type NewGlobalSkillRow,
} from "./schema.ts";

/**
 * 全局可信 Skill 模板与全局 MCP 服务仓储（2026-12-11 T-0127，设计 §1.2 & §2；铁律 4）。
 * 文件名严格匹配 /(repo|repo-[a-z0-9]+)\.ts$/。
 */

export interface GlobalSkillPatch {
  slug?: string;
  title?: string;
  description?: string;
  contentMarkdown?: string;
  mutability?: OntologyToolMutability;
  targetObjectTypes?: OntologyObjectType[];
  enabled?: boolean;
}

export interface GlobalServerPatch {
  slug?: string;
  title?: string;
  description?: string;
  transport?: string;
  url?: string;
  authHeaderName?: string;
  secretCipher?: string;
  secretMask?: string;
  command?: string;
  argsJson?: string[];
  envNamesJson?: string[];
  mutability?: OntologyToolMutability;
  targetObjectTypes?: OntologyObjectType[];
  enabled?: boolean;
}

export interface McpGatewayCatalogRepo {
  listSkills(ex: Executor): Promise<GlobalSkillRow[]>;
  findSkillById(ex: Executor, id: string): Promise<GlobalSkillRow | undefined>;
  findSkillBySlugLower(ex: Executor, slugLower: string): Promise<GlobalSkillRow | undefined>;
  countSkillsByIds(ex: Executor, ids: readonly string[]): Promise<number>;
  insertSkill(tx: Tx, row: NewGlobalSkillRow): Promise<GlobalSkillRow>;
  updateSkill(
    tx: Tx,
    id: string,
    patch: GlobalSkillPatch,
    updatedAt: Date,
  ): Promise<GlobalSkillRow | undefined>;
  deleteSkill(tx: Tx, id: string): Promise<boolean>;

  listServers(ex: Executor): Promise<GlobalServerRow[]>;
  findServerById(ex: Executor, id: string): Promise<GlobalServerRow | undefined>;
  findServerBySlugLower(ex: Executor, slugLower: string): Promise<GlobalServerRow | undefined>;
  countServersByIds(ex: Executor, ids: readonly string[]): Promise<number>;
  insertServer(tx: Tx, row: NewGlobalServerRow): Promise<GlobalServerRow>;
  updateServer(
    tx: Tx,
    id: string,
    patch: GlobalServerPatch,
    updatedAt: Date,
  ): Promise<GlobalServerRow | undefined>;
  deleteServer(tx: Tx, id: string): Promise<boolean>;
}

export function createMcpGatewayCatalogRepo(): McpGatewayCatalogRepo {
  return {
    listSkills(ex) {
      return ex
        .select()
        .from(mcpGatewayGlobalSkills)
        .orderBy(sql`lower(${mcpGatewayGlobalSkills.slug})`, asc(mcpGatewayGlobalSkills.id));
    },

    async findSkillById(ex, id) {
      const rows = await ex
        .select()
        .from(mcpGatewayGlobalSkills)
        .where(eq(mcpGatewayGlobalSkills.id, id));
      return rows[0];
    },

    async findSkillBySlugLower(ex, slugLower) {
      const rows = await ex
        .select()
        .from(mcpGatewayGlobalSkills)
        .where(eq(sql`lower(${mcpGatewayGlobalSkills.slug})`, slugLower));
      return rows[0];
    },

    async countSkillsByIds(ex, ids) {
      if (ids.length === 0) return 0;
      const rows = await ex
        .select({ id: mcpGatewayGlobalSkills.id })
        .from(mcpGatewayGlobalSkills)
        .where(inArray(mcpGatewayGlobalSkills.id, [...ids]));
      return rows.length;
    },

    async insertSkill(tx, row) {
      const rows = await tx.insert(mcpGatewayGlobalSkills).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("全局 Skill 插入后未能读回");
      return created;
    },

    async updateSkill(tx, id, patch, updatedAt) {
      const rows = await tx
        .update(mcpGatewayGlobalSkills)
        .set({ ...patch, updatedAt })
        .where(eq(mcpGatewayGlobalSkills.id, id))
        .returning();
      return rows[0];
    },

    async deleteSkill(tx, id) {
      const rows = await tx
        .delete(mcpGatewayGlobalSkills)
        .where(eq(mcpGatewayGlobalSkills.id, id))
        .returning();
      return rows.length > 0;
    },

    listServers(ex) {
      return ex
        .select()
        .from(mcpGatewayGlobalServers)
        .orderBy(sql`lower(${mcpGatewayGlobalServers.slug})`, asc(mcpGatewayGlobalServers.id));
    },

    async findServerById(ex, id) {
      const rows = await ex
        .select()
        .from(mcpGatewayGlobalServers)
        .where(eq(mcpGatewayGlobalServers.id, id));
      return rows[0];
    },

    async findServerBySlugLower(ex, slugLower) {
      const rows = await ex
        .select()
        .from(mcpGatewayGlobalServers)
        .where(eq(sql`lower(${mcpGatewayGlobalServers.slug})`, slugLower));
      return rows[0];
    },

    async countServersByIds(ex, ids) {
      if (ids.length === 0) return 0;
      const rows = await ex
        .select({ id: mcpGatewayGlobalServers.id })
        .from(mcpGatewayGlobalServers)
        .where(inArray(mcpGatewayGlobalServers.id, [...ids]));
      return rows.length;
    },

    async insertServer(tx, row) {
      const rows = await tx.insert(mcpGatewayGlobalServers).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("全局 MCP 服务插入后未能读回");
      return created;
    },

    async updateServer(tx, id, patch, updatedAt) {
      const rows = await tx
        .update(mcpGatewayGlobalServers)
        .set({ ...patch, updatedAt })
        .where(eq(mcpGatewayGlobalServers.id, id))
        .returning();
      return rows[0];
    },

    async deleteServer(tx, id) {
      const rows = await tx
        .delete(mcpGatewayGlobalServers)
        .where(eq(mcpGatewayGlobalServers.id, id))
        .returning();
      return rows.length > 0;
    },
  };
}
