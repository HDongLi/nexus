import type { Tx } from "@nexus/db";
import type { EventRecord } from "@nexus/event-log";
import {
  deriveClosureSteps,
  deriveStepsFromTelemetry,
  type AdvanceStalkerInput,
  type StalkerBallHolder,
  type StalkerTelemetryKind,
} from "@nexus/stalker";
import {
  DEADLINE_FOLLOW_UP_MS,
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
 * 沙盒合入、七步发版与外部遥测（Kuma 掉线/恢复）到 8×8 矩阵步进的确定性投射
 * （2026-12-10 T-0120，设计 3A §3.2）。
 */

export async function projectClosureOrTelemetryEvent(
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
    case "sessions.sandbox.discarded": {
      const sandboxId = strOf(p, "sandboxId");
      if (!sandboxId) return false;
      const active = await repo.findActiveBySandboxId(tx, sandboxId);
      if (!active) return false;
      const steps = deriveClosureSteps(rowToGuardTuple(active), "rejected", occurredAt);
      await applyStepsInTx(ctx, tx, active, null, steps, meta("沙盒已废弃收口"));
      return true;
    }

    case "sessions.sandbox.merged": {
      const sandboxId = strOf(p, "sandboxId");
      const projectId = strOf(p, "projectId") ?? null;
      const taskTag = strOf(p, "task");
      if (!sandboxId) return false;
      const active =
        (await repo.findActiveBySandboxId(tx, sandboxId)) ??
        (projectId && taskTag
          ? await repo.findActiveByProjectAndTag(tx, projectId, taskTag)
          : undefined);
      if (!active) return false;

      if (active.sourceKind === "kuma_outage") {
        const releaseBall: StalkerBallHolder = {
          kind: "project_admin",
          targetId: projectId ?? active.projectId,
          label: "候选修复已合入，等待工程管理员七步发布上线",
        };
        const followDeadline = plusMs(occurredAt, DEADLINE_FOLLOW_UP_MS);
        const pledgeDeadline = plusMs(occurredAt, DEADLINE_QUEUE_OR_SANDBOX_MS);
        const reportStep: AdvanceStalkerInput = {
          to: "report",
          direction: "up",
          reportOutcome: "done",
          ballWith: releaseBall,
          executionStage: "idle",
          deadlineAt: followDeadline,
          occurredAt,
        };
        let steps: AdvanceStalkerInput[] = [];
        if (active.matrixState === "request" || active.matrixState === "expired") {
          steps = [
            { to: "directive", direction: "down", occurredAt },
            { to: "pledge", direction: "up", deadlineAt: pledgeDeadline, occurredAt },
            reportStep,
          ];
        } else if (active.matrixState === "directive") {
          steps = [
            { to: "pledge", direction: "up", deadlineAt: pledgeDeadline, occurredAt },
            reportStep,
          ];
        } else if (
          active.matrixState === "pledge" ||
          active.matrixState === "query" ||
          active.matrixState === "opinion"
        ) {
          steps = [reportStep];
        } else if (active.matrixState === "report") {
          await repo.updateItem(tx, active.id, {
            status: "open",
            ballKind: releaseBall.kind,
            ballTargetId: releaseBall.targetId,
            ballLabel: releaseBall.label,
            executionStage: "idle",
            deadlineAt: new Date(followDeadline),
            lastEventId: event.id,
            updatedAt: atDate,
          });
          return false;
        }
        if (steps.length === 0) return false;
        await applyStepsInTx(
          ctx,
          tx,
          active,
          null,
          steps,
          meta("排障沙盒候选修复已合入，等待工程管理员七步发布上线"),
        );
        return true;
      }

      const steps = deriveClosureSteps(rowToGuardTuple(active), "completed", occurredAt);
      await applyStepsInTx(ctx, tx, active, null, steps, meta("代码沙盒已合入主线并封存结案"));
      return true;
    }

    case "deploy.release.succeeded": {
      const projectId = strOf(p, "projectId");
      if (!projectId) return false;
      const outages = await repo.findActiveKumaByProject(tx, projectId);
      let changed = false;
      for (let i = 0; i < outages.length; i++) {
        const outage = outages[i]!;
        const steps = deriveClosureSteps(rowToGuardTuple(outage), "completed", occurredAt);
        await applyStepsInTx(ctx, tx, outage, null, steps, {
          ...meta("七步发布成功上线，排障追溯封存结案"),
          idempotencyKeyBase: i === 0 ? keyBase : `${keyBase}:outage:${String(i)}`,
        });
        changed = true;
      }
      return changed;
    }

    case "literature.telemetry.ingested": {
      const kind = strOf(p, "kind");
      if (
        kind !== "kuma.host.down" &&
        kind !== "kuma.service.down" &&
        kind !== "kuma.host.recovered" &&
        kind !== "kuma.service.recovered"
      ) {
        return false;
      }
      const hostNode = strOf(p, "hostNode") ?? null;
      const projectSlug = strOf(p, "projectSlug") ?? "unknown";
      const projectId = strOf(p, "projectId") ?? null;
      const baseKey =
        strOf(p, "correlationKey") ??
        (kind.startsWith("kuma.host.")
          ? `kuma:host:${hostNode ?? "unknown"}`
          : `kuma:service:${hostNode ?? "unknown"}:${projectSlug}`);

      if (kind === "kuma.host.recovered" || kind === "kuma.service.recovered") {
        const activeByKey = await repo.findActiveByCorrelationBase(tx, baseKey);
        const targets =
          activeByKey !== undefined
            ? [activeByKey]
            : projectId
              ? await repo.findActiveKumaByProject(tx, projectId)
              : [];
        let changed = false;
        for (let i = 0; i < targets.length; i++) {
          const target = targets[i]!;
          const steps = deriveStepsFromTelemetry({
            currentState: rowToGuardTuple(target),
            kind: kind as StalkerTelemetryKind,
            projectId: target.projectId,
            occurredAt,
          });
          await applyStepsInTx(ctx, tx, target, null, steps, {
            ...meta(strOf(p, "title") ?? "监控探测恢复绿灯，自动核验结案"),
            idempotencyKeyBase: i === 0 ? keyBase : `${keyBase}:rec:${String(i)}`,
          });
          changed = true;
        }
        return changed;
      }

      if ((await repo.findActiveByCorrelationBase(tx, baseKey)) !== undefined) return false;
      const { correlationKey, parentItemId } = await allocateNewCycleKey(ctx, tx, baseKey);
      const steps = deriveStepsFromTelemetry({
        currentState: null,
        kind: kind as StalkerTelemetryKind,
        projectId,
        occurredAt,
      });
      await applyStepsInTx(
        ctx,
        tx,
        null,
        {
          correlationKey,
          parentItemId,
          sourceKind: "kuma_outage",
          title: strOf(p, "title") ?? baseKey,
          projectId,
          hostNode,
        },
        steps,
        meta(strOf(p, "title") ?? "外部监控探测上报生产异常"),
      );
      return true;
    }

    default:
      return undefined;
  }
}
