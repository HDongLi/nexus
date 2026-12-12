import type { Tx } from "@nexus/db";
import type { EventRecord } from "@nexus/event-log";
import {
  deriveClosureSteps,
  type AdvanceStalkerInput,
  type StalkerBallHolder,
} from "@nexus/stalker";
import {
  DEADLINE_FOLLOW_UP_MS,
  DEADLINE_QUEUE_OR_SANDBOX_MS,
  allocateNewCycleKey,
  applyStepsInTx,
  asObj,
  computeSandboxTaskTag,
  numOf,
  plusMs,
  strOf,
  type StepMeta,
} from "./projector-engine.ts";
import { rowToGuardTuple } from "./schemas.ts";
import type { StalkerContext } from "./shared.ts";

/**
 * 工程任务队列领域事件到 8×8 矩阵步进的确定性投射（2026-12-10 T-0120，设计 3A §3.2）。
 * 2026-12-12 T-0135：队列侧的球归「工程代理角色」（agent_role），排队记作 executionStage = queued；
 * 另消费 agent-topology.task.dispatched，把岗位接球时限折算的死线同步给追溯项。
 */

export async function projectQueueEvent(
  ctx: StalkerContext,
  tx: Tx,
  event: EventRecord,
  meta: (summary: string) => StepMeta,
): Promise<boolean | undefined> {
  const { repo } = ctx.deps;
  const p = asObj(event.payload);
  const occurredAt = event.occurredAt;
  const atDate = new Date(occurredAt);

  switch (event.type) {
    case "queue.task.enqueued": {
      const taskId = strOf(p, "taskId");
      const projectId = strOf(p, "projectId") ?? null;
      const attempt = numOf(p, "attempt") ?? 1;
      const dedupeKey = strOf(p, "dedupeKey") ?? "";
      const source = strOf(p, "source") ?? "api";
      if (!taskId) return false;
      const sandboxTaskTag = computeSandboxTaskTag(taskId, attempt);

      let active = await repo.findActiveByTaskId(tx, taskId);
      if (!active && dedupeKey.startsWith("feedback:")) {
        const fbId = dedupeKey.slice("feedback:".length);
        active =
          (await repo.findActiveByFeedbackId(tx, fbId)) ??
          (await repo.findActiveByCorrelationBase(tx, dedupeKey));
      }
      if (
        !active &&
        (dedupeKey.startsWith("cyber-kuma:") || source === "cybernetics") &&
        projectId
      ) {
        active =
          (dedupeKey ? await repo.findActiveByCorrelationBase(tx, dedupeKey) : undefined) ??
          (await repo.findActiveKumaByProject(tx, projectId))[0];
      }

      const queueBall: StalkerBallHolder = {
        kind: "agent_role",
        targetId: projectId,
        label: "工程代理角色（队列待派）",
      };
      const queueDeadline = plusMs(occurredAt, DEADLINE_QUEUE_OR_SANDBOX_MS);

      if (active !== undefined) {
        active =
          (await repo.updateItem(tx, active.id, {
            taskId,
            sandboxTaskTag,
            projectId: projectId ?? active.projectId,
            updatedAt: atDate,
          })) ?? active;
        if (active.matrixState === "directive" && attempt === 1) return false;
        const drStep: AdvanceStalkerInput = {
          to: "directive",
          direction: "down",
          ballWith: queueBall,
          executionStage: "queued",
          deadlineAt: queueDeadline,
          occurredAt,
        };
        const steps: AdvanceStalkerInput[] =
          active.matrixState === "query"
            ? [{ to: "opinion", direction: "down", occurredAt }, drStep]
            : [drStep];
        await applyStepsInTx(
          ctx,
          tx,
          active,
          null,
          steps,
          meta(attempt > 1 ? `任务第 ${String(attempt)} 次重试入队` : "任务已下达工程队列"),
        );
        return true;
      }

      const { correlationKey, parentItemId } = await allocateNewCycleKey(ctx, tx, `task:${taskId}`);
      await applyStepsInTx(
        ctx,
        tx,
        null,
        {
          correlationKey,
          parentItemId,
          sourceKind: "queue_task",
          title: `工程队列任务（来源：${source}）`,
          projectId,
          taskId,
          sandboxTaskTag,
        },
        [
          {
            to: "directive",
            direction: "down",
            ballWith: queueBall,
            executionStage: "queued",
            deadlineAt: queueDeadline,
            occurredAt,
          },
        ],
        meta("新建工程队列施工指令"),
      );
      return true;
    }

    case "queue.task.waiting": {
      if (p.cause === "blocked") return false;
      const taskId = strOf(p, "taskId");
      const sandboxId = strOf(p, "sandboxId");
      const projectId = strOf(p, "projectId") ?? null;
      const active =
        (taskId ? await repo.findActiveByTaskId(tx, taskId) : undefined) ??
        (sandboxId ? await repo.findActiveBySandboxId(tx, sandboxId) : undefined);
      if (!active || active.matrixState !== "pledge") return false;

      const toState = active.queryStreak >= 2 ? "request" : "query";
      await applyStepsInTx(
        ctx,
        tx,
        active,
        null,
        [
          {
            to: toState,
            direction: "up",
            ballWith: {
              kind: "project_admin",
              targetId: projectId ?? active.projectId,
              label: "执行中断等待工程管理员介入",
            },
            executionStage: "idle",
            deadlineAt: plusMs(occurredAt, DEADLINE_FOLLOW_UP_MS),
            occurredAt,
          },
        ],
        meta(`任务无回执中断（${String(p.cause ?? "waiting")}），球权切给工程管理员`),
      );
      return true;
    }

    case "queue.task.done": {
      const taskId = strOf(p, "taskId");
      const sandboxId = strOf(p, "sandboxId");
      const active =
        (taskId ? await repo.findActiveByTaskId(tx, taskId) : undefined) ??
        (sandboxId ? await repo.findActiveBySandboxId(tx, sandboxId) : undefined);
      if (!active || active.sourceKind === "kuma_outage") return false;
      const steps = deriveClosureSteps(rowToGuardTuple(active), "completed", occurredAt);
      await applyStepsInTx(ctx, tx, active, null, steps, meta("队列任务核验完成并封存结案"));
      return true;
    }

    case "queue.task.canceled": {
      const taskId = strOf(p, "taskId");
      const sandboxId = strOf(p, "sandboxId");
      const active =
        (taskId ? await repo.findActiveByTaskId(tx, taskId) : undefined) ??
        (sandboxId ? await repo.findActiveBySandboxId(tx, sandboxId) : undefined);
      if (!active) return false;
      const steps = deriveClosureSteps(rowToGuardTuple(active), "rejected", occurredAt);
      await applyStepsInTx(ctx, tx, active, null, steps, meta("队列任务已取消收口"));
      return true;
    }

    case "agent-topology.task.dispatched": {
      // 2026-12-12 T-0135（设计 §3.1 第 2 条）：组织拓扑派单带来按岗位接球时限算出的 deadlineAt，
      // 它才是这张单的初始接球死线；入队投射给的 30 分钟只是占位。只在追溯项仍停在开卷的
      // directive + queued 时同步（代理已接球立约、或已超期的不回改），幂等重发的派单不再动死线。
      const taskId = strOf(p, "taskId");
      const deadlineAt = strOf(p, "deadlineAt");
      const projectId = strOf(p, "projectId") ?? null;
      const toNodeId = strOf(p, "toNodeId") ?? null;
      if (!taskId || !deadlineAt || !Number.isFinite(Date.parse(deadlineAt))) return false;
      if (p.deduplicated === true) return false;
      const roleBall: StalkerBallHolder = {
        kind: "agent_role",
        targetId: toNodeId ?? projectId,
        label: `代理角色 ${toNodeId ?? "工程"}（岗位待接球）`,
      };

      const active = await repo.findActiveByTaskId(tx, taskId);
      if (active === undefined) {
        // 派单事件先于入队事件到：按岗位死线直接开卷；随后到的 queue.task.enqueued 走
        // 「directive + attempt 1」分支只补关联，不重复开卷、不覆盖死线
        const { correlationKey, parentItemId } = await allocateNewCycleKey(
          ctx,
          tx,
          `task:${taskId}`,
        );
        await applyStepsInTx(
          ctx,
          tx,
          null,
          {
            correlationKey,
            parentItemId,
            sourceKind: "queue_task",
            title: strOf(p, "title") ?? "组织拓扑受控派单",
            projectId,
            taskId,
            sandboxTaskTag: computeSandboxTaskTag(taskId, 1),
          },
          [
            {
              to: "directive",
              direction: "down",
              ballWith: roleBall,
              executionStage: "queued",
              deadlineAt,
              occurredAt,
            },
          ],
          meta("组织拓扑派单按岗位接球时限开卷"),
        );
        return true;
      }
      if (active.matrixState !== "directive" || active.executionStage !== "queued") return false;
      await repo.updateItem(tx, active.id, {
        deadlineAt: new Date(deadlineAt),
        ...(active.ballKind === "agent_role"
          ? { ballTargetId: roleBall.targetId, ballLabel: roleBall.label }
          : {}),
        lastEventId: event.id,
        updatedAt: atDate,
      });
      return false;
    }

    default:
      return undefined;
  }
}
