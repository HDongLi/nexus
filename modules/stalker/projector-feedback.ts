import type { Tx } from "@nexus/db";
import type { EventRecord } from "@nexus/event-log";
import {
  deriveClosureSteps,
  type AdvanceStalkerInput,
  type StalkerBallHolder,
} from "@nexus/stalker";
import {
  DEADLINE_FEEDBACK_REPLY_MS,
  DEADLINE_FEEDBACK_TRIAGE_MS,
  DEADLINE_QUEUE_OR_SANDBOX_MS,
  allocateNewCycleKey,
  applyStepsInTx,
  asObj,
  plusMs,
  strOf,
  type StepMeta,
} from "./projector-engine.ts";
import { rowToGuardTuple } from "./schemas.ts";
import type { StalkerContext } from "./shared.ts";

/**
 * 意见反馈领域事件到 8×8 矩阵步进的确定性投射（2026-12-10 T-0120，设计 3A §3.2）。
 */

export async function projectFeedbackEvent(
  ctx: StalkerContext,
  tx: Tx,
  event: EventRecord,
  keyBase: string,
  meta: (summary: string) => StepMeta,
): Promise<boolean | undefined> {
  const { repo } = ctx.deps;
  const p = asObj(event.payload);
  const occurredAt = event.occurredAt;
  const atDate = new Date(occurredAt);

  switch (event.type) {
    case "feedback.item.created": {
      const itemId = strOf(p, "itemId");
      const projectId = strOf(p, "projectId") ?? null;
      if (!itemId) return false;
      if ((await repo.findActiveByFeedbackId(tx, itemId)) !== undefined) return false;
      const { correlationKey, parentItemId } = await allocateNewCycleKey(
        ctx,
        tx,
        `feedback:${itemId}`,
      );
      const fbType = strOf(p, "type") ?? "idea";
      await applyStepsInTx(
        ctx,
        tx,
        null,
        {
          correlationKey,
          parentItemId,
          sourceKind: "feedback",
          title: `用户意见反馈（${fbType}）`,
          projectId,
          feedbackItemId: itemId,
          submitterId: strOf(p, "actorId") ?? null,
        },
        [
          {
            to: "opinion",
            direction: "peer",
            ballWith: { kind: "system_admin", targetId: null, label: "系统管理员待分拣" },
            deadlineAt: plusMs(occurredAt, DEADLINE_FEEDBACK_TRIAGE_MS),
            occurredAt,
          },
        ],
        meta("收到新意见反馈，等待系统管理员分拣"),
      );
      return true;
    }

    case "feedback.item.questioned": {
      const itemId = strOf(p, "itemId");
      if (!itemId) return false;
      const active = await repo.findActiveByFeedbackId(tx, itemId);
      if (!active) return false;
      const targetState = active.queryStreak >= 2 ? "directive" : "query";
      const ballWith: StalkerBallHolder =
        targetState === "query"
          ? { kind: "submitter", targetId: active.submitterId, label: "等待意见提交人补充澄清" }
          : { kind: "system_admin", targetId: null, label: "连问已满上限，转系统管理员裁决" };
      const targetStep: AdvanceStalkerInput = {
        to: targetState,
        direction: "down",
        ballWith,
        deadlineAt: plusMs(occurredAt, DEADLINE_FEEDBACK_REPLY_MS),
        occurredAt,
      };
      // 2026-12-11 审查 #247 M-3：严守 A[Qu, Dr] = 0，连问满 2 次在 query 态转 directive 时经 Qu -> Op -> Dr 两步过闸。
      const steps: AdvanceStalkerInput[] =
        targetState === "directive" && active.matrixState === "query"
          ? [{ to: "opinion", direction: "down", occurredAt }, targetStep]
          : [targetStep];
      await applyStepsInTx(ctx, tx, active, null, steps, meta("向意见提交人发起追问澄清"));
      return true;
    }

    case "feedback.item.replied": {
      const itemId = strOf(p, "itemId");
      if (!itemId) return false;
      const active = await repo.findActiveByFeedbackId(tx, itemId);
      if (active !== undefined) {
        if (active.matrixState !== "query") return false;
        await applyStepsInTx(
          ctx,
          tx,
          active,
          null,
          [
            {
              to: "opinion",
              direction: "up",
              ballWith: { kind: "system_admin", targetId: null, label: "提交人已回复，待重新分拣" },
              deadlineAt: plusMs(occurredAt, DEADLINE_FEEDBACK_TRIAGE_MS),
              occurredAt,
            },
          ],
          meta("意见提交人已补充答复，球权归还系统管理员"),
        );
        return true;
      }
      if (p.reopened !== true) return false;
      const latest = await repo.findLatestByFeedbackId(tx, itemId);
      const { correlationKey, parentItemId } = await allocateNewCycleKey(
        ctx,
        tx,
        `feedback:${itemId}`,
      );
      await applyStepsInTx(
        ctx,
        tx,
        null,
        {
          correlationKey,
          parentItemId: latest?.id ?? parentItemId,
          sourceKind: "feedback",
          title: latest ? `${latest.title}（重开）` : "用户意见留言重开",
          projectId: strOf(p, "projectId") ?? latest?.projectId ?? null,
          feedbackItemId: itemId,
          submitterId: latest?.submitterId ?? strOf(p, "actorId") ?? null,
        },
        [
          {
            to: "opinion",
            direction: "peer",
            ballWith: { kind: "system_admin", targetId: null, label: "意见重开待系统管理员分拣" },
            deadlineAt: plusMs(occurredAt, DEADLINE_FEEDBACK_TRIAGE_MS),
            occurredAt,
          },
        ],
        meta("已封存意见经提交人留言开启关联新周期子卷"),
      );
      return true;
    }

    case "feedback.item.returned": {
      const itemId = strOf(p, "itemId");
      if (!itemId) return false;
      const latest = await repo.findLatestByFeedbackId(tx, itemId);
      if (latest !== undefined && !latest.isTerminal) {
        const closeSteps = deriveClosureSteps(rowToGuardTuple(latest), "rejected", occurredAt);
        await applyStepsInTx(ctx, tx, latest, null, closeSteps, {
          ...meta("关联施工任务未完成，封存本轮尝试"),
          idempotencyKeyBase: `${keyBase}:seal`,
        });
      }
      const { correlationKey, parentItemId } = await allocateNewCycleKey(
        ctx,
        tx,
        `feedback:${itemId}`,
      );
      await applyStepsInTx(
        ctx,
        tx,
        null,
        {
          correlationKey,
          parentItemId: latest?.id ?? parentItemId,
          sourceKind: "feedback",
          title: latest?.title ?? "退回待重新分拣意见",
          projectId: strOf(p, "projectId") ?? latest?.projectId ?? null,
          feedbackItemId: itemId,
          taskId: null,
          submitterId: latest?.submitterId ?? null,
        },
        [
          {
            to: "opinion",
            direction: "peer",
            ballWith: {
              kind: "system_admin",
              targetId: null,
              label: "关联施工任务未完成已退回，等待系统管理员重新分拣",
            },
            deadlineAt: plusMs(occurredAt, DEADLINE_FEEDBACK_TRIAGE_MS),
            occurredAt,
          },
        ],
        meta("关联施工任务未完成已退回，开启新周期子卷等待重新分拣"),
      );
      return true;
    }

    case "feedback.item.accepted": {
      const itemId = strOf(p, "itemId");
      const taskId = strOf(p, "taskId");
      const projectId = strOf(p, "projectId") ?? null;
      if (!itemId || !taskId) return false;
      let active = await repo.findActiveByFeedbackId(tx, itemId);
      if (!active) return false;
      active =
        (await repo.updateItem(tx, active.id, {
          taskId,
          projectId: projectId ?? active.projectId,
          updatedAt: atDate,
        })) ?? active;
      const directiveStep: AdvanceStalkerInput = {
        to: "directive",
        direction: "down",
        ballWith: { kind: "agent_role", targetId: projectId, label: "工程代理角色（队列待派）" },
        executionStage: "queued",
        deadlineAt: plusMs(occurredAt, DEADLINE_QUEUE_OR_SANDBOX_MS),
        occurredAt,
      };
      const steps: AdvanceStalkerInput[] =
        active.matrixState === "query"
          ? [{ to: "opinion", direction: "down", occurredAt }, directiveStep]
          : [directiveStep];
      await applyStepsInTx(ctx, tx, active, null, steps, meta("意见已接纳并转入工程任务队列"));
      return true;
    }

    case "feedback.item.rejected":
    case "feedback.item.completed": {
      const itemId = strOf(p, "itemId");
      if (!itemId) return false;
      const active = await repo.findActiveByFeedbackId(tx, itemId);
      if (!active) return false;
      const resolution = event.type === "feedback.item.completed" ? "completed" : "rejected";
      const steps = deriveClosureSteps(rowToGuardTuple(active), resolution, occurredAt);
      await applyStepsInTx(
        ctx,
        tx,
        active,
        null,
        steps,
        meta(resolution === "completed" ? "意见已办结封存" : "意见已驳回封存"),
      );
      return true;
    }

    default:
      return undefined;
  }
}
