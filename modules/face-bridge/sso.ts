import type { CurrentUser } from "@nexus/contracts";
import type { Db } from "@nexus/db";
import { randomBytes } from "node:crypto";
import { faceBridgeErrorCodes } from "./codes.ts";
import { sha256Hex } from "./hmac.ts";
import type { FaceBridgeRepo } from "./repo.ts";
import { sanitizeBridgeNextPath, type IssueBridgeTicketM2mInput } from "./schemas.ts";
import type {
  FaceBridgeIdentityPort,
  FaceBridgeLog,
  FaceBridgeRuntimeConfig,
  FaceBridgeTuning,
} from "./shared.ts";
import type { BridgeTransport } from "./transport.ts";

/**
 * 60 秒一次性跨面单点换票签发、防夺权硬门禁与原子消费即焚兑换（2026-12-10 T-0117，设计 2B §4.2）：
 * - Prod 请求签票：拼接 `/bridge/login#ticket=<rawTicket>&next=<encodedNext>` URL 片段，杜绝日志与 Referer 泄露；
 * - Dev 机间签票：强制校验 sourceNode === headerNodeId，严禁覆盖或冒用 Dev 原生账号（source_node IS NULL）与异源账号；
 *   明文票据由 32 字节高熵随机数生成（nx_sso_ 前缀），库内仅存 64 位 SHA-256 摘要；
 * - Dev 浏览器兑换：单条 DELETE ... RETURNING 原子销毁票据，二次复核用户同源未停用后签发 auth_method='bridge' 会话。
 */

export const SSO_TICKET_PREFIX = "nx_sso_";

export function generateRawSsoTicket(): string {
  return `${SSO_TICKET_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export type RequestSsoTicketResult =
  | { kind: "ok"; redirectUrl: string; expiresInSeconds: number }
  | { kind: "not_configured" }
  | { kind: "account_conflict"; message: string }
  | { kind: "user_disabled"; message: string }
  | { kind: "tickets_busy"; message: string }
  | { kind: "peer_unreachable" };

export async function requestSsoTicketFromProd(
  deps: {
    config: FaceBridgeRuntimeConfig;
    identity: FaceBridgeIdentityPort;
    transport: BridgeTransport;
    now: () => Date;
    log: FaceBridgeLog;
    tuning: FaceBridgeTuning;
  },
  input: { caller: CurrentUser; nextPath?: string | undefined; traceId?: string | undefined },
): Promise<RequestSsoTicketResult> {
  if (deps.config.mode !== "prod") {
    return { kind: "not_configured" };
  }
  const safeNextPath = sanitizeBridgeNextPath(input.nextPath);
  const facts = await deps.identity.getCallerRosterFacts(input.caller.id);
  if (facts === undefined || facts.isDisabled) {
    return { kind: "user_disabled", message: "当前生产账号已停用，无法发起跨面跳转" };
  }

  let reply;
  try {
    reply = await deps.transport({
      baseUrl: deps.config.devBaseUrl,
      endpointPath: "/api/v1/bridge/m2m/tickets",
      senderNodeId: deps.config.nodeId,
      sharedSecret: deps.config.sharedSecret,
      body: {
        username: facts.username,
        displayName: facts.displayName,
        sourceNode: deps.config.nodeId,
        nextPath: safeNextPath,
      },
      now: deps.now,
      maxResponseBytes: deps.tuning.maxBodyBytes,
    });
  } catch (err: unknown) {
    deps.log.warn(
      { err, requestId: input.traceId, targetDevBaseUrl: deps.config.devBaseUrl },
      "向研发中枢请求一次性单点换票失败",
    );
    return { kind: "peer_unreachable" };
  }

  if (reply.status === 201 && typeof reply.json === "object" && reply.json !== null) {
    const record = reply.json as { ticket?: unknown; expiresAt?: unknown };
    if (typeof record.ticket === "string" && typeof record.expiresAt === "string") {
      const expiresMs = new Date(record.expiresAt).getTime();
      const nowMs = deps.now().getTime();
      const expiresInSeconds = Number.isFinite(expiresMs)
        ? Math.max(1, Math.round((expiresMs - nowMs) / 1000))
        : 60;
      const origin = deps.config.devPublicOrigin.replace(/\/+$/, "");
      const redirectUrl = `${origin}/bridge/login#ticket=${encodeURIComponent(record.ticket)}&next=${encodeURIComponent(safeNextPath)}`;
      return { kind: "ok", redirectUrl, expiresInSeconds };
    }
  }

  const remoteError =
    typeof reply.json === "object" && reply.json !== null
      ? (reply.json as { error?: { code?: unknown; message?: unknown } }).error
      : undefined;
  const remoteCode = typeof remoteError?.code === "string" ? remoteError.code : "";
  const remoteMessage = typeof remoteError?.message === "string" ? remoteError.message : "";

  if (reply.status === 403 && remoteCode === faceBridgeErrorCodes.accountConflict) {
    return {
      kind: "account_conflict",
      message:
        remoteMessage || "目标研发中枢存在同名本机或异源账号，为保护账号安全拒绝跨面免密换票",
    };
  }
  if (reply.status === 403 && remoteCode === faceBridgeErrorCodes.userDisabled) {
    return {
      kind: "user_disabled",
      message: remoteMessage || "该账号在研发中枢已停用，无法免密换票",
    };
  }
  if (reply.status === 429 && remoteCode === faceBridgeErrorCodes.ticketsBusy) {
    return {
      kind: "tickets_busy",
      message: remoteMessage || "研发中枢在途单点票据已满，请稍后再试",
    };
  }

  deps.log.warn(
    { status: reply.status, remoteCode, requestId: input.traceId },
    "研发中枢单点签票返回非预期响应",
  );
  return { kind: "peer_unreachable" };
}

export type IssueTicketM2mResult =
  | { kind: "ok"; ticket: string; expiresAt: string }
  | { kind: "node_mismatch" }
  | { kind: "account_conflict" }
  | { kind: "user_disabled" }
  | { kind: "tickets_busy" };

export async function issueTicketM2mOnDev(
  deps: {
    db: Db;
    repo: FaceBridgeRepo;
    identity: FaceBridgeIdentityPort;
    ticketTtlSeconds: number;
    now: () => Date;
    tuning: FaceBridgeTuning;
  },
  input: {
    headerNodeId: string;
    body: IssueBridgeTicketM2mInput;
    traceId?: string | undefined;
  },
): Promise<IssueTicketM2mResult> {
  if (input.body.sourceNode !== input.headerNodeId) {
    return { kind: "node_mismatch" };
  }

  const target = await deps.identity.resolveTicketTarget({
    headerNodeId: input.headerNodeId,
    username: input.body.username,
    displayName: input.body.displayName,
    traceId: input.traceId,
  });
  if (target.kind === "account_conflict") return { kind: "account_conflict" };
  if (target.kind === "user_disabled") return { kind: "user_disabled" };

  const at = deps.now();
  let activeCount = await deps.repo.countActiveTickets(deps.db, at);
  if (activeCount >= deps.tuning.maxActiveTickets) {
    await deps.repo.pruneExpiredTickets(deps.db, at);
    activeCount = await deps.repo.countActiveTickets(deps.db, at);
    if (activeCount >= deps.tuning.maxActiveTickets) {
      return { kind: "tickets_busy" };
    }
  }

  const rawTicket = generateRawSsoTicket();
  const ticketHash = sha256Hex(rawTicket);
  const safeNextPath = sanitizeBridgeNextPath(input.body.nextPath);
  const expiresAt = new Date(at.getTime() + deps.ticketTtlSeconds * 1000);

  await deps.repo.insertTicket(deps.db, {
    ticketHash,
    userId: target.userId,
    username: target.username,
    sourceNode: input.headerNodeId,
    nextPath: safeNextPath,
    expiresAt,
    createdAt: at,
  });

  return { kind: "ok", ticket: rawTicket, expiresAt: expiresAt.toISOString() };
}

export type ExchangeSsoTicketResult =
  | { kind: "ok"; user: CurrentUser; token: string; nextPath: string }
  | { kind: "invalid" };

export async function exchangeSsoTicketOnDev(
  deps: {
    db: Db;
    repo: FaceBridgeRepo;
    identity: FaceBridgeIdentityPort;
    now: () => Date;
  },
  input: { rawTicket: string; ip: string; traceId?: string | undefined },
): Promise<ExchangeSsoTicketResult> {
  const ticketHash = sha256Hex(input.rawTicket);
  const at = deps.now();
  const consumed = await deps.repo.consumeTicket(deps.db, ticketHash, at);
  if (consumed === undefined) {
    return { kind: "invalid" };
  }

  const session = await deps.identity.createBridgeSession({
    userId: consumed.userId,
    expectedSourceNode: consumed.sourceNode,
    ip: input.ip,
    traceId: input.traceId,
  });
  if (session.kind !== "ok") {
    return { kind: "invalid" };
  }

  return {
    kind: "ok",
    user: session.user,
    token: session.token,
    nextPath: sanitizeBridgeNextPath(consumed.nextPath),
  };
}
