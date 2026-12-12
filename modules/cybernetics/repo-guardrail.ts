import type { Executor } from "@nexus/db";
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { cyberneticsApprovals, type CyberneticsApprovalRow } from "./schema.ts";

/**
 * 控制芯核高危 MCP 工具护栏专用 SQL 仓储（2026-12-12 T-0137，设计 §5.3；铁律 4）。
 * 文件名严守 repo-[a-z0-9]+ 正则。
 */

export interface CyberneticsGuardrailRepo {
  findInFlightMcpToolApproval(
    ex: Executor,
    projectId: string,
    toolName: string,
  ): Promise<CyberneticsApprovalRow | undefined>;
  findValidApprovedMcpToolGrant(
    ex: Executor,
    projectId: string,
    toolName: string,
    validSince: Date,
  ): Promise<CyberneticsApprovalRow | undefined>;
}

export function createCyberneticsGuardrailRepo(): CyberneticsGuardrailRepo {
  return {
    async findInFlightMcpToolApproval(ex, projectId, toolName) {
      const rows = await ex
        .select()
        .from(cyberneticsApprovals)
        .where(
          and(
            eq(cyberneticsApprovals.actionKind, "allow_critical_mcp_tool"),
            eq(cyberneticsApprovals.projectId, projectId),
            eq(cyberneticsApprovals.capability, toolName),
            inArray(cyberneticsApprovals.status, ["pending", "executing"]),
          ),
        )
        .limit(1);
      return rows[0];
    },

    async findValidApprovedMcpToolGrant(ex, projectId, toolName, validSince) {
      const rows = await ex
        .select()
        .from(cyberneticsApprovals)
        .where(
          and(
            eq(cyberneticsApprovals.actionKind, "allow_critical_mcp_tool"),
            eq(cyberneticsApprovals.projectId, projectId),
            eq(cyberneticsApprovals.capability, toolName),
            eq(cyberneticsApprovals.status, "approved"),
            gte(cyberneticsApprovals.decidedAt, validSince),
          ),
        )
        .orderBy(desc(cyberneticsApprovals.decidedAt), desc(cyberneticsApprovals.id))
        .limit(1);
      return rows[0];
    },
  };
}
