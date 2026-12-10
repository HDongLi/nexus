import type { CurrentUser } from "@nexus/contracts";
import { NAME_MAX_CODE_POINTS } from "./names.ts";

/**
 * 跨面身份桥接端口的类型定义与纯清洗规则（2026-12-10 T-0117，从 bridge-port.ts 拆出守 400 行红线）。
 */

export interface BridgeRosterItemInput {
  username: string;
  displayName: string;
  status: "active" | "disabled";
  sourceNode: string;
}

export interface BridgeSyncedUserView {
  userId: string;
  username: string;
  sourceNode: string;
  syncedAt: string;
}

export type SyncRosterBatchResult =
  | { kind: "ok"; synced: number; skippedLocal: number; skippedPeerConflict: number }
  | { kind: "node_mismatch" };

export type ResolveTicketTargetResult =
  | { kind: "ok"; userId: string; username: string }
  | { kind: "account_conflict" }
  | { kind: "user_disabled" };

export type CreateBridgeSessionResult =
  | { kind: "ok"; user: CurrentUser; token: string; expiresAt: Date }
  | { kind: "invalid" };

export interface IdentityBridgePort {
  listLocalRoster(): Promise<
    Array<{ username: string; displayName: string; status: "active" | "disabled" }>
  >;
  listSyncedUsers(): Promise<BridgeSyncedUserView[]>;
  getCallerRosterFacts(
    userId: string,
  ): Promise<{ username: string; displayName: string; isDisabled: boolean } | undefined>;
  syncRosterBatch(input: {
    headerNodeId: string;
    users: readonly BridgeRosterItemInput[];
    traceId?: string | undefined;
  }): Promise<SyncRosterBatchResult>;
  resolveTicketTarget(input: {
    headerNodeId: string;
    username: string;
    displayName: string;
    traceId?: string | undefined;
  }): Promise<ResolveTicketTargetResult>;
  createBridgeSession(input: {
    userId: string;
    expectedSourceNode: string;
    ip: string;
    traceId?: string | undefined;
  }): Promise<CreateBridgeSessionResult>;
  resolveFeedbackAuthor(input: {
    sourceNode: string;
    username: string;
    displayName: string;
  }): Promise<{ userId: string; username: string }>;
}

const CONTROL_CHARS = /\p{Cc}/gu;

export function cleanSyncedDisplayName(raw: string, fallbackUsername: string): string {
  const stripped = raw.replace(CONTROL_CHARS, "").trim();
  if (stripped === "") return fallbackUsername;
  const points = Array.from(stripped);
  return points.length <= NAME_MAX_CODE_POINTS
    ? stripped
    : points.slice(0, NAME_MAX_CODE_POINTS).join("");
}

export function isolatedAuthorUsername(
  sourceNode: string,
  username: string,
  suffix?: number,
): string {
  const base = `${sourceNode}__${username}`.replace(/[^A-Za-z0-9_-]/g, "_");
  if (suffix === undefined) return base.slice(0, 64);
  const tag = `-${String(suffix)}`;
  return `${base.slice(0, 64 - tag.length)}${tag}`;
}
