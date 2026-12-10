import type { Db, Tx } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import { ITEM_CREATED, ITEM_REPLIED, payloadSchemas } from "./events.ts";
import { createFeedbackBridgeRepo, type FeedbackBridgeRepo } from "./repo-bridge.ts";
import type { FeedbackStatus, FeedbackType } from "./schemas.ts";
import { statusOf } from "./state.ts";

/**
 * 意见模块跨面协同桥窄服务端口（2026-12-10 T-0117，设计 2B §1.2、§4.3）：
 * - Dev 接收 Prod 上报的新建意见（按 projectSlug 映射 Dev 工程 ID，未匹配时利用无外键设计保底写入 remoteProjectId）与追加回复；
 * - Dev 提取公开状态与公开帖子（answer / notice，严格剥离 internal 备注）；
 * - Prod 接收 Dev 回写的公开处理进展（created_by_id 置 null，幂等插入公开帖并同步状态与 mergeCommit）。
 */

export interface PublicWritebackPost {
  remotePostId: string;
  kind: "answer" | "notice";
  text: string;
  at: string;
}

export interface FeedbackWritebackSnapshot {
  targetNode: string;
  remoteFeedbackId: string;
  status: FeedbackStatus;
  mergeCommit: string | null;
  updatedAt: string;
  posts: PublicWritebackPost[];
}

export type IngestForwardedReplyResult =
  | { kind: "ok"; devFeedbackId: string; deduplicated: boolean }
  | { kind: "not_found" };

export interface FeedbackBridgePort {
  ingestForwardedSubmit(input: {
    sourceNode: string;
    remoteFeedbackId: string;
    remoteProjectId: string;
    resolvedDevProjectId?: string | undefined;
    projectSlug: string;
    authorUserId: string;
    type: FeedbackType;
    text: string;
    createdAt: string;
    traceId?: string | undefined;
  }): Promise<{ devFeedbackId: string; deduplicated: boolean }>;

  ingestForwardedReply(input: {
    sourceNode: string;
    remoteFeedbackId: string;
    remotePostId: string;
    authorUserId: string;
    text: string;
    at: string;
    traceId?: string | undefined;
  }): Promise<IngestForwardedReplyResult>;

  readPublicWritebackSnapshot(
    devFeedbackId: string,
  ): Promise<FeedbackWritebackSnapshot | undefined>;

  applyWritebackOnProd(input: {
    remoteFeedbackId: string;
    status: FeedbackStatus;
    mergeCommit: string | null;
    updatedAt: string;
    posts: readonly PublicWritebackPost[];
  }): Promise<{ updated: boolean }>;
}

const REOPENABLE_STATUSES = new Set(["questioned", "done", "rejected"]);

export function createFeedbackBridgePort(deps: {
  db: Db;
  eventLog: Pick<EventLog, "emit">;
  repo?: FeedbackBridgeRepo | undefined;
  now?: (() => Date) | undefined;
}): FeedbackBridgePort {
  const repo = deps.repo ?? createFeedbackBridgeRepo();
  const now = deps.now ?? ((): Date => new Date());

  const emitEvent = async (
    tx: Tx,
    type: typeof ITEM_CREATED | typeof ITEM_REPLIED,
    subject: string,
    payload: unknown,
    traceId?: string | undefined,
  ): Promise<void> => {
    const schema = payloadSchemas[type];
    if (schema !== undefined && !schema.safeParse(payload).success) {
      throw new Error(`事件 ${type} payload 形状不合法`);
    }
    await deps.eventLog.emit(
      {
        type,
        source: "feedback",
        subject,
        payload,
        occurredAt: now().toISOString(),
        ...(traceId === undefined ? {} : { traceId }),
      },
      tx,
    );
  };

  return {
    async ingestForwardedSubmit(input) {
      const projectId = input.resolvedDevProjectId ?? input.remoteProjectId;
      const storedText =
        input.resolvedDevProjectId !== undefined
          ? input.text.trim()
          : `[源节点工程: ${input.projectSlug || "未登记"}] ${input.text.trim()}`;
      const createdAt = new Date(input.createdAt);

      return deps.db.transaction(async (tx) => {
        const inserted = await repo.insertRemoteItemIfAbsent(tx, {
          id: randomUUID(),
          projectId,
          createdById: input.authorUserId,
          type: input.type,
          text: storedText,
          status: "pending",
          taskId: null,
          mergeCommit: null,
          likeCount: 0,
          sourceNode: input.sourceNode,
          remoteFeedbackId: input.remoteFeedbackId,
          createdAt,
          updatedAt: createdAt,
        });
        if (inserted !== undefined) {
          await emitEvent(
            tx,
            ITEM_CREATED,
            inserted.id,
            {
              itemId: inserted.id,
              projectId: inserted.projectId,
              type: input.type,
              actorId: input.authorUserId,
            },
            input.traceId,
          );
          return { devFeedbackId: inserted.id, deduplicated: false };
        }
        const existing = await repo.findByRemoteSource(
          tx,
          input.sourceNode,
          input.remoteFeedbackId,
        );
        if (existing === undefined) {
          throw new Error("跨面意见幂等写入冲突后未能读回既有记录");
        }
        return { devFeedbackId: existing.id, deduplicated: true };
      });
    },

    async ingestForwardedReply(input) {
      const at = new Date(input.at);
      return deps.db.transaction(async (tx): Promise<IngestForwardedReplyResult> => {
        const existing = await repo.findByRemoteSource(
          tx,
          input.sourceNode,
          input.remoteFeedbackId,
        );
        if (existing === undefined) return { kind: "not_found" };

        const insertedPost = await repo.insertRemotePostIfAbsent(tx, {
          id: randomUUID(),
          itemId: existing.id,
          kind: "user",
          createdById: input.authorUserId,
          remotePostId: input.remotePostId,
          text: input.text.trim(),
          at,
        });
        if (insertedPost === undefined) {
          return { kind: "ok", devFeedbackId: existing.id, deduplicated: true };
        }
        const reopened = REOPENABLE_STATUSES.has(existing.status);
        if (reopened) {
          await repo.reopenFromRemoteReply(tx, existing.id, at);
        }
        await emitEvent(
          tx,
          ITEM_REPLIED,
          existing.id,
          {
            itemId: existing.id,
            projectId: existing.projectId,
            reopened,
            actorId: input.authorUserId,
          },
          input.traceId,
        );
        return { kind: "ok", devFeedbackId: existing.id, deduplicated: false };
      });
    },

    async readPublicWritebackSnapshot(devFeedbackId) {
      const item = await repo.findById(deps.db, devFeedbackId);
      if (item === undefined || item.sourceNode === null || item.remoteFeedbackId === null) {
        return undefined;
      }
      const rawPosts = await repo.listPublicWritebackPosts(deps.db, item.id);
      const posts: PublicWritebackPost[] = rawPosts
        .filter(
          (post): post is typeof post & { kind: "answer" | "notice" } =>
            post.kind === "answer" || post.kind === "notice",
        )
        .map((post) => ({
          remotePostId: post.id,
          kind: post.kind,
          text: post.text,
          at: post.at.toISOString(),
        }));
      return {
        targetNode: item.sourceNode,
        remoteFeedbackId: item.remoteFeedbackId,
        status: statusOf(item.status),
        mergeCommit: item.mergeCommit,
        updatedAt: item.updatedAt.toISOString(),
        posts,
      };
    },

    async applyWritebackOnProd(input) {
      const updatedAt = new Date(input.updatedAt);
      return deps.db.transaction(async (tx) => {
        const existing = await repo.findById(tx, input.remoteFeedbackId);
        if (existing === undefined) return { updated: false };

        await repo.updateProdItemStatus(tx, existing.id, {
          status: input.status,
          mergeCommit: input.status === "pending" ? null : input.mergeCommit,
          updatedAt,
        });
        for (const post of input.posts) {
          // 双重防线：绝不允许 internal 内部备注在 Prod 落库。
          if (post.kind !== "answer" && post.kind !== "notice") continue;
          await repo.insertRemotePostIfAbsent(tx, {
            id: randomUUID(),
            itemId: existing.id,
            kind: post.kind,
            createdById: null,
            remotePostId: post.remotePostId,
            text: post.text,
            at: new Date(post.at),
          });
        }
        return { updated: true };
      });
    },
  };
}
