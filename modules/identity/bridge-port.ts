import { isUniqueViolation, type Db, type Tx } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import {
  cleanSyncedDisplayName,
  isolatedAuthorUsername,
  type BridgeRosterItemInput,
  type BridgeSyncedUserView,
  type CreateBridgeSessionResult,
  type IdentityBridgePort,
  type ResolveTicketTargetResult,
  type SyncRosterBatchResult,
} from "./bridge-helpers.ts";
import {
  SESSION_BRIDGE_EXCHANGED,
  USER_BRIDGE_SYNCED,
  sessionBridgeExchangedPayload,
  userBridgeSyncedPayload,
} from "./events.ts";
import { NAME_MAX_CODE_POINTS, USERNAME_PATTERN } from "./names.ts";
import {
  createIdentityBridgeRepo,
  type BridgeUserRow,
  type IdentityBridgeRepo,
} from "./repo-bridge.ts";
import { toUser, type IdentityLog } from "./shared.ts";
import { hashToken, newSessionToken, SESSION_TTL_MS } from "./tokens.ts";

/**
 * 跨面协同桥窄服务端口（2026-12-10 T-0117，设计 2B §1.2、§4.1、§4.2）：
 * 独立拆出以守住 identity/service.ts ≤ 300 行与 repo.ts ≤ 400 行，且不改动 Account(7键)/Person(4键)/CurrentUser(4键)。
 */

export { SESSION_BRIDGE_EXCHANGED, USER_BRIDGE_SYNCED };
export type {
  BridgeRosterItemInput,
  BridgeSyncedUserView,
  CreateBridgeSessionResult,
  IdentityBridgePort,
  ResolveTicketTargetResult,
  SyncRosterBatchResult,
};

export function createIdentityBridgePort(deps: {
  db: Db;
  eventLog: Pick<EventLog, "emit">;
  repo?: IdentityBridgeRepo | undefined;
  now?: (() => Date) | undefined;
  log?: IdentityLog | undefined;
}): IdentityBridgePort {
  const repo = deps.repo ?? createIdentityBridgeRepo();
  const now = deps.now ?? ((): Date => new Date());

  const emitBridgeEvent = async (
    tx: Tx,
    type: typeof USER_BRIDGE_SYNCED | typeof SESSION_BRIDGE_EXCHANGED,
    subject: string,
    payload: unknown,
    traceId?: string | undefined,
  ): Promise<void> => {
    const schema =
      type === USER_BRIDGE_SYNCED ? userBridgeSyncedPayload : sessionBridgeExchangedPayload;
    if (!schema.safeParse(payload).success) throw new Error(`事件 ${type} payload 形状不合法`);
    await deps.eventLog.emit(
      {
        type,
        source: "identity",
        subject,
        payload,
        occurredAt: now().toISOString(),
        ...(traceId === undefined ? {} : { traceId }),
      },
      tx,
    );
  };

  const insertPasswordlessSyncedUser = async (
    tx: Tx,
    input: {
      username: string;
      displayName: string;
      sourceNode: string;
      at: Date;
      emitCreated: boolean;
      traceId?: string | undefined;
    },
  ): Promise<BridgeUserRow> => {
    const inserted = await repo.insertUser(tx, {
      id: randomUUID(),
      username: input.username,
      displayName: input.displayName,
      passwordHash: null,
      isAdmin: false,
      disabledAt: null,
      sourceNode: input.sourceNode,
      syncedAt: input.at,
      passwordChangedAt: input.at,
      createdAt: input.at,
      updatedAt: input.at,
    });
    if (input.emitCreated) {
      await emitBridgeEvent(
        tx,
        USER_BRIDGE_SYNCED,
        inserted.username,
        {
          userId: inserted.id,
          sourceNode: input.sourceNode,
          action: "created",
          status: "active",
        },
        input.traceId,
      );
    }
    return inserted;
  };

  return {
    async listLocalRoster() {
      const rows = await repo.listLocalRoster(deps.db);
      return rows.map((row) => ({
        username: row.username,
        displayName: row.displayName,
        status: row.disabledAt === null ? ("active" as const) : ("disabled" as const),
      }));
    },

    async listSyncedUsers() {
      const rows = await repo.listSyncedUsers(deps.db);
      return rows
        .filter((row): row is typeof row & { sourceNode: string } => row.sourceNode !== null)
        .map((row) => ({
          userId: row.id,
          username: row.username,
          sourceNode: row.sourceNode,
          syncedAt: (row.syncedAt ?? row.updatedAt).toISOString(),
        }));
    },

    async getCallerRosterFacts(userId) {
      const row = await repo.findCallerRosterFacts(deps.db, userId);
      if (row === undefined) return undefined;
      return {
        username: row.username,
        displayName: row.displayName,
        isDisabled: row.disabledAt !== null,
      };
    },

    async syncRosterBatch({ headerNodeId, users, traceId }) {
      for (const item of users) {
        if (item.sourceNode !== headerNodeId) return { kind: "node_mismatch" };
      }
      let synced = 0;
      let skippedLocal = 0;
      let skippedPeerConflict = 0;

      for (const item of users) {
        if (!USERNAME_PATTERN.test(item.username)) continue;
        const at = now();
        const displayName = cleanSyncedDisplayName(item.displayName, item.username);
        const outcome = await deps.db.transaction(async (tx) => {
          const existing = await repo.findByUsernameLower(tx, item.username.toLowerCase());
          if (existing === undefined) {
            if (item.status === "disabled") return "noop_disabled" as const;
            await insertPasswordlessSyncedUser(tx, {
              username: item.username,
              displayName,
              sourceNode: headerNodeId,
              at,
              emitCreated: true,
              traceId,
            });
            return "synced" as const;
          }
          if (existing.sourceNode === null) {
            deps.log?.warn(
              { username: item.username, sourceNode: headerNodeId, outcome: "conflict_local" },
              "跨面名单同步跳过：与本机原生账号重名，保护原生账号不被覆盖",
            );
            return "conflict_local" as const;
          }
          if (existing.sourceNode !== headerNodeId) {
            deps.log?.warn(
              {
                username: item.username,
                sourceNode: headerNodeId,
                existingSourceNode: existing.sourceNode,
                outcome: "conflict_peer",
              },
              "跨面名单同步跳过：与另一生产节点已同步账号重名",
            );
            return "conflict_peer" as const;
          }
          const nextDisabledAt = item.status === "disabled" ? (existing.disabledAt ?? at) : null;
          await repo.updateSyncedUser(tx, existing.id, {
            displayName,
            disabledAt: nextDisabledAt,
            syncedAt: at,
            updatedAt: at,
          });
          if (item.status === "disabled") await repo.revokeSessionsAndTokens(tx, existing.id);
          await emitBridgeEvent(
            tx,
            USER_BRIDGE_SYNCED,
            existing.username,
            {
              userId: existing.id,
              sourceNode: headerNodeId,
              action: "updated",
              status: item.status,
            },
            traceId,
          );
          return "synced" as const;
        });

        if (outcome === "synced") synced += 1;
        else if (outcome === "conflict_local") skippedLocal += 1;
        else if (outcome === "conflict_peer") skippedPeerConflict += 1;
      }

      return { kind: "ok", synced, skippedLocal, skippedPeerConflict };
    },

    async resolveTicketTarget({ headerNodeId, username, displayName, traceId }) {
      const at = now();
      const safeDisplay = cleanSyncedDisplayName(displayName, username);
      return deps.db.transaction(async (tx): Promise<ResolveTicketTargetResult> => {
        const existing = await repo.findByUsernameLower(tx, username.toLowerCase());
        if (existing !== undefined) {
          if (existing.sourceNode === null || existing.sourceNode !== headerNodeId) {
            deps.log?.warn(
              {
                username,
                requestNode: headerNodeId,
                existingSourceNode: existing.sourceNode,
                existingIsAdmin: existing.isAdmin,
              },
              "安全告警：拒绝跨面单点换票签发，目标账号属于本机原生账号或异源生产节点",
            );
            return { kind: "account_conflict" };
          }
          if (existing.disabledAt !== null) return { kind: "user_disabled" };
          await repo.updateSyncedUser(tx, existing.id, {
            displayName: safeDisplay,
            disabledAt: null,
            syncedAt: at,
            updatedAt: at,
          });
          return { kind: "ok", userId: existing.id, username: existing.username };
        }
        const inserted = await insertPasswordlessSyncedUser(tx, {
          username,
          displayName: safeDisplay,
          sourceNode: headerNodeId,
          at,
          emitCreated: true,
          traceId,
        });
        return { kind: "ok", userId: inserted.id, username: inserted.username };
      });
    },

    async createBridgeSession({ userId, expectedSourceNode, ip, traceId }) {
      const token = newSessionToken();
      const tokenHash = await hashToken(token);
      const at = now();
      const expiresAt = new Date(at.getTime() + SESSION_TTL_MS);

      return deps.db.transaction(async (tx): Promise<CreateBridgeSessionResult> => {
        const user = await repo.findById(tx, userId);
        if (
          user === undefined ||
          user.sourceNode !== expectedSourceNode ||
          user.disabledAt !== null
        ) {
          return { kind: "invalid" };
        }
        await repo.deleteExpiredSessions(tx, at);
        await repo.insertBridgeSession(tx, {
          id: randomUUID(),
          userId: user.id,
          tokenHash,
          authMethod: "bridge",
          createdAt: at,
          lastSeenAt: at,
          expiresAt,
        });
        await emitBridgeEvent(
          tx,
          SESSION_BRIDGE_EXCHANGED,
          user.username,
          { userId: user.id, sourceNode: expectedSourceNode, ip },
          traceId,
        );
        return { kind: "ok", user: toUser(user), token, expiresAt };
      });
    },

    async resolveFeedbackAuthor({ sourceNode, username, displayName }) {
      const at = now();
      const safeDisplay = cleanSyncedDisplayName(displayName, username);
      try {
        return await deps.db.transaction(async (tx) => {
          const direct = await repo.findByUsernameLower(tx, username.toLowerCase());
          if (direct === undefined) {
            const inserted = await insertPasswordlessSyncedUser(tx, {
              username,
              displayName: safeDisplay,
              sourceNode,
              at,
              emitCreated: true,
            });
            return { userId: inserted.id, username: inserted.username };
          }
          if (direct.sourceNode === sourceNode) {
            return { userId: direct.id, username: direct.username };
          }
          // 撞上 Dev 原生或异源账号：派生受控隔离占位账号 <sourceNode>__<username>，不丢单亦不污染原生账号。
          for (let attempt = 0; attempt < 50; attempt++) {
            const candidate = isolatedAuthorUsername(
              sourceNode,
              username,
              attempt === 0 ? undefined : attempt + 1,
            );
            const occ = await repo.findByUsernameLower(tx, candidate.toLowerCase());
            if (occ === undefined) {
              const inserted = await insertPasswordlessSyncedUser(tx, {
                username: candidate,
                displayName: `${safeDisplay} (${sourceNode})`.slice(0, NAME_MAX_CODE_POINTS),
                sourceNode,
                at,
                emitCreated: false,
              });
              return { userId: inserted.id, username: inserted.username };
            }
            if (occ.sourceNode === sourceNode) return { userId: occ.id, username: occ.username };
          }
          throw new Error(`无法为跨面意见提交人 ${sourceNode}/${username} 派生隔离占位账号`);
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          const existing = await repo.findByUsernameLower(deps.db, username.toLowerCase());
          if (existing !== undefined && existing.sourceNode === sourceNode) {
            return { userId: existing.id, username: existing.username };
          }
        }
        throw err;
      }
    },
  };
}
