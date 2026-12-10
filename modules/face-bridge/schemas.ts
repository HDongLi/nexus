import { currentUser } from "@nexus/http-kit";
import { z } from "zod";

/**
 * 跨面协同桥纯数据 Zod Schema 与防开放重定向规则（2026-12-10 T-0117，设计 2B §3..§5）。
 * 仅依赖 @nexus/http-kit 与 zod，满足铁律 5（生成契约时不起数据库、不触碰其他业务模块）。
 */

export const BRIDGE_NODE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;
export const BRIDGE_USERNAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const BRIDGE_NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
export const BRIDGE_SIGNATURE_PATTERN = /^v1=[0-9a-f]{64}$/;
export const BRIDGE_DEFAULT_NEXT_PATH = "/dev";

const SELF_LOOP_PREFIXES = ["/login", "/bridge/login", "/signin-oidc", "/api"] as const;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * 防开放重定向（Open Redirect）站内安全路径归一化（设计 2B §4.2）：
 * 必须以单斜杠 `/` 开头、不得以 `//` 或 `/\` 开头、不得含反斜杠或控制字符、且不得指向登录/换票/API 路径自身，
 * 不满足时统一回退为 `"/dev"`。
 */
export function sanitizeBridgeNextPath(raw: string | undefined): string {
  if (raw === undefined || typeof raw !== "string") return BRIDGE_DEFAULT_NEXT_PATH;
  const trimmed = raw.trim();
  if (
    trimmed === "" ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    hasControlChar(trimmed)
  ) {
    return BRIDGE_DEFAULT_NEXT_PATH;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "http://nexus.local");
  } catch {
    return BRIDGE_DEFAULT_NEXT_PATH;
  }
  if (parsed.origin !== "http://nexus.local") return BRIDGE_DEFAULT_NEXT_PATH;
  const cleanPathname = parsed.pathname.replace(/\/+$/, "") || "/";
  for (const prefix of SELF_LOOP_PREFIXES) {
    if (cleanPathname === prefix || cleanPathname.startsWith(`${prefix}/`)) {
      return BRIDGE_DEFAULT_NEXT_PATH;
    }
  }
  return `${parsed.pathname}${parsed.search}`;
}

const uuid = z.string().uuid();
const datetime = z.iso.datetime();
const count = z.number().int().min(0);
export const bridgeNodeIdSchema = z.string().regex(BRIDGE_NODE_ID_PATTERN);
export const bridgeUsernameSchema = z.string().regex(BRIDGE_USERNAME_PATTERN);

export const bridgeModeSchema = z.enum(["disabled", "prod", "dev"]);
export type BridgeMode = z.output<typeof bridgeModeSchema>;

export const bridgeStatusResponseSchema = z.strictObject({
  mode: bridgeModeSchema,
  nodeId: z.string().nullable(),
  targetDevOrigin: z.string().nullable(),
  peerNodes: z.array(z.string()),
});
export type BridgeStatusView = z.output<typeof bridgeStatusResponseSchema>;

export const createBridgeSsoTicketRequestSchema = z.strictObject({
  nextPath: z.string().max(512).optional(),
});
export const createBridgeSsoTicketResponseSchema = z.strictObject({
  redirectUrl: z.string().min(1),
  expiresInSeconds: z.number().int().min(1),
});

export const exchangeBridgeSsoTicketRequestSchema = z.strictObject({
  ticket: z.string().min(20).max(200),
});
export const exchangeBridgeSsoTicketResponseSchema = z.strictObject({
  user: currentUser,
  nextPath: z.string().min(1),
});

export const syncedBridgeUserItemSchema = z.strictObject({
  userId: uuid,
  username: z.string().min(1),
  sourceNode: z.string().min(1),
  syncedAt: datetime,
});
export const listBridgeSyncedUsersResponseSchema = z.strictObject({
  users: z.array(syncedBridgeUserItemSchema),
});

export const rosterItemM2mSchema = z.strictObject({
  username: bridgeUsernameSchema,
  displayName: z.string().max(80),
  status: z.enum(["active", "disabled"]),
  sourceNode: bridgeNodeIdSchema,
});
export type RosterItemM2m = z.output<typeof rosterItemM2mSchema>;

export const syncBridgeRosterM2mRequestSchema = z.strictObject({
  users: z.array(rosterItemM2mSchema).min(1).max(100),
});
export const syncBridgeRosterM2mResponseSchema = z.strictObject({
  synced: count,
  skippedLocal: count,
  skippedPeerConflict: count,
});

export const issueBridgeTicketM2mRequestSchema = z.strictObject({
  username: bridgeUsernameSchema,
  displayName: z.string().max(80),
  sourceNode: bridgeNodeIdSchema,
  nextPath: z.string().max(512).optional(),
});
export type IssueBridgeTicketM2mInput = z.output<typeof issueBridgeTicketM2mRequestSchema>;

export const issueBridgeTicketM2mResponseSchema = z.strictObject({
  ticket: z.string().min(20).max(200),
  expiresAt: datetime,
});

export const bridgeFeedbackTypeSchema = z.enum(["bug", "idea", "question"]);
export const bridgeFeedbackStatusSchema = z.enum([
  "pending",
  "questioned",
  "queued",
  "done",
  "rejected",
]);

export const feedbackSubmitM2mSchema = z.strictObject({
  kind: z.literal("feedback_submit"),
  remoteFeedbackId: uuid,
  remoteProjectId: uuid,
  projectSlug: z.string().max(128),
  type: bridgeFeedbackTypeSchema,
  text: z.string().min(1).max(8000),
  authorUsername: bridgeUsernameSchema,
  authorDisplayName: z.string().max(80),
  createdAt: datetime,
});
export type FeedbackSubmitM2mPayload = z.output<typeof feedbackSubmitM2mSchema>;

export const feedbackReplyM2mSchema = z.strictObject({
  kind: z.literal("feedback_reply"),
  remoteFeedbackId: uuid,
  remotePostId: uuid,
  authorUsername: bridgeUsernameSchema,
  authorDisplayName: z.string().max(80),
  text: z.string().min(1).max(8000),
  at: datetime,
});
export type FeedbackReplyM2mPayload = z.output<typeof feedbackReplyM2mSchema>;

export const forwardBridgeFeedbackM2mRequestSchema = z.discriminatedUnion("kind", [
  feedbackSubmitM2mSchema,
  feedbackReplyM2mSchema,
]);
export type ForwardBridgeFeedbackM2mInput = z.output<typeof forwardBridgeFeedbackM2mRequestSchema>;

export const forwardBridgeFeedbackM2mResponseSchema = z.strictObject({
  devFeedbackId: uuid,
  deduplicated: z.boolean(),
});

export const publicReplyPostM2mSchema = z.strictObject({
  remotePostId: uuid,
  kind: z.enum(["answer", "notice"]),
  text: z.string().min(1).max(8000),
  at: datetime,
});

export const writebackBridgeFeedbackM2mRequestSchema = z.strictObject({
  remoteFeedbackId: uuid,
  status: bridgeFeedbackStatusSchema,
  mergeCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable(),
  updatedAt: datetime,
  posts: z.array(publicReplyPostM2mSchema).max(200),
});
export type WritebackBridgeFeedbackM2mInput = z.output<
  typeof writebackBridgeFeedbackM2mRequestSchema
>;

export const writebackBridgeFeedbackM2mResponseSchema = z.strictObject({
  updated: z.boolean(),
});
