import type { Tx } from "@nexus/db";
import type { EventRecord } from "@nexus/event-log";
import {
  deriveStepsFromReceipt,
  type AdvanceStalkerInput,
  type StalkerBallHolder,
} from "@nexus/stalker";
import {
  DEADLINE_FOLLOW_UP_MS,
  DEADLINE_QUEUE_OR_SANDBOX_MS,
  allocateNewCycleKey,
  applyStepsInTx,
  asObj,
  executeExplicitRecordStep,
  numOf,
  plusMs,
  strOf,
  type StepMeta,
} from "./projector-engine.ts";
import { projectFeedbackEvent } from "./projector-feedback.ts";
import { projectQueueEvent } from "./projector-queue.ts";
import { projectClosureOrTelemetryEvent } from "./projector-telemetry.ts";
import type { StalkerItemRow } from "./schema.ts";
import { rowToGuardTuple } from "./schemas.ts";
import type { StalkerContext } from "./shared.ts";

/**
 * EventLog 领域事件到 @nexus/stalker 8×8 矩阵步进的总分派与沙盒启动/6键回执分支
 * （2026-12-10 T-0120，设计 3A §3.2）。
 * 2026-12-12 T-0135：沙盒/会话一侧的球归「工程代理角色」（agent_role），在跑记作 executionStage = in_sandbox。
 */

export { executeExplicitRecordStep };

function buildResumeToPledgeSteps(
  current: StalkerItemRow,
  ballWith: StalkerBallHolder,
  deadlineAt: string,
  occurredAt: string,
): AdvanceStalkerInput[] {
  const pledgeStep: AdvanceStalkerInput = {
    to: "pledge",
    direction: "up",
    ballWith,
    executionStage: "in_sandbox",
    deadlineAt,
    occurredAt,
  };
  switch (current.matrixState) {
    case "pledge":
    case "declare":
      return [];
    case "directive":
    case "opinion":
      return [pledgeStep];
    case "request":
    case "report":
    case "expired":
      return [{ to: "directive", direction: "down", occurredAt }, pledgeStep];
    case "query":
      // 严守 A[Qu,Dr]=0：先经 Qu -> Op (down，重置 k=0) 再进 Op -> Pl (up)
      return [{ to: "opinion", direction: "down", occurredAt }, pledgeStep];
    default:
      return [];
  }
}

export async function projectEventInTx(
  ctx: StalkerContext,
  tx: Tx,
  event: EventRecord,
): Promise<boolean> {
  if (event.source === "stalker") return false;
  const { repo } = ctx.deps;
  const p = asObj(event.payload);
  const occurredAt = event.occurredAt;
  const atDate = new Date(occurredAt);
  const keyBase = `ev:${String(event.id)}`;

  if ((await repo.findStepByIdempotencyKey(tx, keyBase)) !== undefined) {
    return false;
  }

  const meta = (summary: string): StepMeta => ({
    summary,
    actorId: strOf(p, "actorId") ?? null,
    eventId: event.id,
    idempotencyKeyBase: keyBase,
    traceId: event.traceId,
  });

  const fbOut = await projectFeedbackEvent(ctx, tx, event, keyBase, meta);
  if (fbOut !== undefined) return fbOut;

  const qOut = await projectQueueEvent(ctx, tx, event, meta);
  if (qOut !== undefined) return qOut;

  const telOut = await projectClosureOrTelemetryEvent(ctx, tx, event, keyBase, meta);
  if (telOut !== undefined) return telOut;

  switch (event.type) {
    case "sessions.session.created": {
      if (p.kind !== "sandbox") return false;
      const sessionId = strOf(p, "sessionId");
      const projectId = strOf(p, "projectId");
      const name = strOf(p, "name") ?? "";
      if (!sessionId || !projectId) return false;
      if ((await repo.findActiveBySessionId(tx, sessionId)) !== undefined) return false;

      if (name.length > 0) {
        const matchedQueue = await repo.findActiveByProjectAndTag(tx, projectId, name);
        if (matchedQueue !== undefined) {
          await repo.updateItem(tx, matchedQueue.id, {
            sessionId,
            lastEventId: event.id,
            updatedAt: atDate,
          });
          return false;
        }
      }

      const { correlationKey, parentItemId } = await allocateNewCycleKey(
        ctx,
        tx,
        `sandbox-session:${sessionId}`,
      );
      await applyStepsInTx(
        ctx,
        tx,
        null,
        {
          correlationKey,
          parentItemId,
          sourceKind: "sandbox",
          title: name.length > 0 ? `沙盒施工：${name}` : `沙盒会话 ${sessionId.slice(0, 8)}`,
          projectId,
          sessionId,
          sandboxTaskTag: name.length > 0 ? name : null,
        },
        [
          {
            to: "directive",
            direction: "down",
            ballWith: {
              kind: "agent_role",
              targetId: sessionId,
              label: "工程代理角色（沙盒准备启动）",
            },
            executionStage: "in_sandbox",
            deadlineAt: plusMs(occurredAt, DEADLINE_QUEUE_OR_SANDBOX_MS),
            occurredAt,
          },
        ],
        meta("创建独立沙盒会话"),
      );
      return true;
    }

    case "sessions.sandbox.created": {
      const sandboxId = strOf(p, "sandboxId");
      const projectId = strOf(p, "projectId");
      const taskTag = strOf(p, "task") ?? "";
      if (!sandboxId || !projectId) return false;
      if ((await repo.findActiveBySandboxId(tx, sandboxId)) !== undefined) return false;

      if (taskTag.length > 0) {
        const matched = await repo.findActiveByProjectAndTag(tx, projectId, taskTag);
        if (matched !== undefined) {
          await repo.updateItem(tx, matched.id, {
            sandboxId,
            lastEventId: event.id,
            updatedAt: atDate,
          });
          return false;
        }
      }

      const { correlationKey, parentItemId } = await allocateNewCycleKey(
        ctx,
        tx,
        `sandbox:${sandboxId}`,
      );
      await applyStepsInTx(
        ctx,
        tx,
        null,
        {
          correlationKey,
          parentItemId,
          sourceKind: "sandbox",
          title: taskTag.length > 0 ? `沙盒分支：${taskTag}` : `沙盒 ${sandboxId.slice(0, 8)}`,
          projectId,
          sandboxId,
          sandboxTaskTag: taskTag.length > 0 ? taskTag : null,
        },
        [
          {
            to: "directive",
            direction: "down",
            ballWith: {
              kind: "agent_role",
              targetId: sandboxId,
              label: "工程代理角色（隔离沙盒已就绪）",
            },
            executionStage: "in_sandbox",
            deadlineAt: plusMs(occurredAt, DEADLINE_QUEUE_OR_SANDBOX_MS),
            occurredAt,
          },
        ],
        meta("创建隔离代码沙盒"),
      );
      return true;
    }

    case "sessions.session.started":
    case "queue.task.dispatched":
    case "queue.task.resumed": {
      if (event.type === "sessions.session.started" && p.kind !== "sandbox") return false;
      const sessionId = strOf(p, "sessionId");
      const sandboxId = strOf(p, "sandboxId");
      const taskId = strOf(p, "taskId");

      const active =
        (sessionId ? await repo.findActiveBySessionId(tx, sessionId) : undefined) ??
        (sandboxId ? await repo.findActiveBySandboxId(tx, sandboxId) : undefined) ??
        (taskId ? await repo.findActiveByTaskId(tx, taskId) : undefined);
      if (!active) return false;

      const updated =
        (await repo.updateItem(tx, active.id, {
          ...(sandboxId && !active.sandboxId ? { sandboxId } : {}),
          ...(sessionId && !active.sessionId ? { sessionId } : {}),
          updatedAt: atDate,
        })) ?? active;

      const sandboxBall: StalkerBallHolder = {
        kind: "agent_role",
        targetId: updated.sessionId ?? updated.sandboxId ?? updated.taskId,
        label: "工程代理角色（沙盒履约中）",
      };
      const steps = buildResumeToPledgeSteps(
        updated,
        sandboxBall,
        plusMs(occurredAt, DEADLINE_QUEUE_OR_SANDBOX_MS),
        occurredAt,
      );
      if (steps.length === 0) return false;
      await applyStepsInTx(ctx, tx, updated, null, steps, meta("沙盒代理接令立约并挂载执行死线"));
      return true;
    }

    case "sessions.receipt.recorded": {
      const sessionId = strOf(p, "sessionId");
      const sandboxId = strOf(p, "sandboxId") ?? null;
      const projectId = strOf(p, "projectId") ?? null;
      const status = strOf(p, "status");
      if (status !== "done" && status !== "blocked" && status !== "failed") return false;
      const asksCount = numOf(p, "asksCount") ?? 0;

      let active =
        (sandboxId ? await repo.findActiveBySandboxId(tx, sandboxId) : undefined) ??
        (sessionId ? await repo.findActiveBySessionId(tx, sessionId) : undefined);

      if (!active && sessionId) {
        const { correlationKey, parentItemId } = await allocateNewCycleKey(
          ctx,
          tx,
          `session:${sessionId}`,
        );
        active =
          (await applyStepsInTx(
            ctx,
            tx,
            null,
            {
              correlationKey,
              parentItemId,
              sourceKind: "session_diagnosis",
              title: `诊断会话 ${sessionId.slice(0, 8)}`,
              projectId,
              sessionId,
              sandboxId,
            },
            [
              {
                to: "pledge",
                direction: "up",
                ballWith: {
                  kind: "agent_role",
                  targetId: sessionId,
                  label: "工程代理角色（诊断会话执行中）",
                },
                executionStage: "in_sandbox",
                deadlineAt: plusMs(occurredAt, DEADLINE_QUEUE_OR_SANDBOX_MS),
                occurredAt,
              },
            ],
            { ...meta("诊断会话立约执行"), idempotencyKeyBase: `${keyBase}:open` },
          )) ?? undefined;
      }
      if (!active) return false;

      const hasCodeSandbox = sandboxId !== null || active.sandboxId !== null;
      const derived = deriveStepsFromReceipt({
        currentState: rowToGuardTuple(active),
        receipt: { status, asksCount },
        hasCodeSandbox,
        projectId: projectId ?? active.projectId,
        occurredAt,
        followUpDeadlineAt: plusMs(occurredAt, DEADLINE_FOLLOW_UP_MS),
      });

      const decorated = derived.map((step) => {
        if (step.to === "declare") return step;
        const label =
          status === "blocked" && asksCount > 0
            ? active!.sourceKind === "kuma_outage"
              ? "候选修复就绪，请工程管理员预览、合入并发布"
              : "代理请示候选方案，待工程管理员裁决"
            : status === "blocked"
              ? "代理提问澄清，待工程管理员答复"
              : status === "failed"
                ? "执行失败待重试或废弃"
                : "完工待预览合入";
        return {
          ...step,
          ballWith: {
            kind: "project_admin" as const,
            targetId: projectId ?? active!.projectId,
            label,
          },
        };
      });

      const summary =
        status === "done"
          ? hasCodeSandbox
            ? "代理提交完工回执，球权移交工程管理员预览合入"
            : "无改码诊断会话提交完工回执，经两步过闸自动办结"
          : status === "blocked"
            ? "代理提交受阻回执，球权移交工程管理员"
            : "代理提交失败回执，球权移交工程管理员处置";
      await applyStepsInTx(ctx, tx, active, null, decorated, meta(summary));
      return true;
    }

    default:
      return false;
  }
}
