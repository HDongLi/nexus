import type { FaceBridgeOutboxRunner } from "./outbox.ts";
import type { ForwardBridgeFeedbackM2mInput, WritebackBridgeFeedbackM2mInput } from "./schemas.ts";
import type { FaceBridgeDeps } from "./shared.ts";
import type { BridgeFeedbackType } from "./shared-types.ts";

/**
 * 跨面意见双向汇聚与公开结论回写用例（2026-12-10 T-0117 / T-0121 拆出，守住 service.ts ≤ 300 行红线）。
 */

export type ForwardFeedbackM2mResult =
  | { kind: "ok"; devFeedbackId: string; deduplicated: boolean }
  | { kind: "not_found" };

export function createFaceBridgeFeedbackBridge(
  deps: Pick<FaceBridgeDeps, "config" | "identity" | "feedback" | "resolveDevProjectIdBySlug">,
  outbox: FaceBridgeOutboxRunner,
) {
  return {
    async forwardFeedbackM2m(input: {
      headerNodeId: string;
      body: ForwardBridgeFeedbackM2mInput;
      traceId?: string | undefined;
    }): Promise<ForwardFeedbackM2mResult> {
      const { headerNodeId, body, traceId } = input;
      const author = await deps.identity.resolveFeedbackAuthor({
        sourceNode: headerNodeId,
        username: body.authorUsername,
        displayName: body.authorDisplayName,
      });
      if (body.kind === "feedback_submit") {
        const resolvedDevProjectId =
          body.projectSlug !== ""
            ? await deps.resolveDevProjectIdBySlug(body.projectSlug)
            : undefined;
        const outcome = await deps.feedback.ingestForwardedSubmit({
          sourceNode: headerNodeId,
          remoteFeedbackId: body.remoteFeedbackId,
          remoteProjectId: body.remoteProjectId,
          resolvedDevProjectId,
          projectSlug: body.projectSlug,
          authorUserId: author.userId,
          type: body.type,
          text: body.text,
          createdAt: body.createdAt,
          traceId,
        });
        return { kind: "ok", ...outcome };
      }
      return deps.feedback.ingestForwardedReply({
        sourceNode: headerNodeId,
        remoteFeedbackId: body.remoteFeedbackId,
        remotePostId: body.remotePostId,
        authorUserId: author.userId,
        text: body.text,
        at: body.at,
        traceId,
      });
    },

    async writebackFeedbackM2m(input: {
      headerNodeId: string;
      body: WritebackBridgeFeedbackM2mInput;
    }): Promise<{ kind: "ok"; updated: boolean } | { kind: "node_mismatch" }> {
      if (input.headerNodeId !== "dev") return { kind: "node_mismatch" };
      return { kind: "ok", ...(await deps.feedback.applyWritebackOnProd(input.body)) };
    },

    async enqueueFeedbackSubmit(input: {
      remoteFeedbackId: string;
      remoteProjectId: string;
      projectSlug: string;
      type: BridgeFeedbackType;
      text: string;
      authorUsername: string;
      authorDisplayName: string;
      createdAt: string;
    }): Promise<void> {
      if (deps.config.mode !== "prod") return;
      await outbox.enqueue({
        targetNode: "dev",
        kind: "feedback_submit",
        dedupeKey: `feedback_submit:${input.remoteFeedbackId}`,
        payload: { ...input },
      });
    },

    async enqueueFeedbackReply(input: {
      remoteFeedbackId: string;
      remotePostId: string;
      authorUsername: string;
      authorDisplayName: string;
      text: string;
      at: string;
    }): Promise<void> {
      if (deps.config.mode !== "prod") return;
      await outbox.enqueue({
        targetNode: "dev",
        kind: "feedback_reply",
        dedupeKey: `feedback_reply:${input.remotePostId}`,
        payload: { ...input },
      });
    },

    async enqueueFeedbackWriteback(devFeedbackId: string): Promise<void> {
      if (deps.config.mode !== "dev") return;
      const snapshot = await deps.feedback.readPublicWritebackSnapshot(devFeedbackId);
      if (snapshot === undefined) return;
      await outbox.enqueue({
        targetNode: snapshot.targetNode,
        kind: "feedback_update",
        dedupeKey: `feedback_update:${devFeedbackId}`,
        payload: {
          remoteFeedbackId: snapshot.remoteFeedbackId,
          status: snapshot.status,
          mergeCommit: snapshot.mergeCommit,
          updatedAt: snapshot.updatedAt,
          posts: snapshot.posts,
        },
      });
    },
  };
}
