import type { Executor } from "@nexus/db";
import { asc, eq } from "drizzle-orm";
import {
  faceBridgeGatewaySnapshots,
  type GatewaySnapshotRow,
  type NewGatewaySnapshotRow,
} from "./schema.ts";

/**
 * 跨面 AI 网关快照表 SQL 仓储（铁律 4；2026-12-10 T-0121，设计 3B §3、§4.3）。
 */

export interface FaceBridgeGatewayRepo {
  findGatewaySnapshot(ex: Executor, nodeId: string): Promise<GatewaySnapshotRow | undefined>;
  upsertGatewaySnapshot(ex: Executor, row: NewGatewaySnapshotRow): Promise<GatewaySnapshotRow>;
  listGatewaySnapshots(ex: Executor): Promise<GatewaySnapshotRow[]>;
}

export function createFaceBridgeGatewayRepo(): FaceBridgeGatewayRepo {
  return {
    async findGatewaySnapshot(ex, nodeId) {
      const rows = await ex
        .select()
        .from(faceBridgeGatewaySnapshots)
        .where(eq(faceBridgeGatewaySnapshots.nodeId, nodeId))
        .limit(1);
      return rows[0];
    },

    async upsertGatewaySnapshot(ex, row) {
      const rows = await ex
        .insert(faceBridgeGatewaySnapshots)
        .values(row)
        .onConflictDoUpdate({
          target: faceBridgeGatewaySnapshots.nodeId,
          set: {
            overallHealth: row.overallHealth,
            okProviders: row.okProviders,
            totalProviders: row.totalProviders,
            defaultCapability: row.defaultCapability,
            strictModels: row.strictModels,
            providers: row.providers,
            routes: row.routes,
            observedAt: row.observedAt,
            syncedAt: row.syncedAt,
          },
        })
        .returning();
      return rows[0]!;
    },

    async listGatewaySnapshots(ex) {
      return ex
        .select()
        .from(faceBridgeGatewaySnapshots)
        .orderBy(asc(faceBridgeGatewaySnapshots.nodeId));
    },
  };
}
