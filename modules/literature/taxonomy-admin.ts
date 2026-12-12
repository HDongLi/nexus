import type { Tx } from "@nexus/db";
import { LiteratureError, literatureErrorCodes } from "./codes.ts";
import { CASE_PHASE_TRANSITIONED, CASE_TAXONOMY_UPDATED } from "./events.ts";
import { mergeCalibratedBusinessDomains, normalizeBusinessDomains } from "./phase-matrix.ts";
import { recordPhaseTransitionEntry } from "./repo-phase.ts";
import type { LiteratureProjectScope } from "./repo-taxonomy.ts";
import type { LiteratureCaseRow } from "./schema.ts";
import type {
  IntentGenre,
  LiteratureFacetsView,
  UpdateLiteratureCaseTaxonomyInput,
} from "./schemas-taxonomy.ts";
import { toLiteratureCaseSummary, type LiteratureCaseSummary } from "./schemas.ts";
import { ZERO_PROJECT_ID, type LiteratureCaller, type LiteratureContext } from "./shared.ts";
import { validateBusinessDomain } from "./taxonomy.ts";
import { isCaseVisibleToCaller } from "./why.ts";

/**
 * 文献案卷实时分面聚合与两级管理员分类校准用例
 * （2026-12-11 T-0125，设计 §3.4 & §4.3）。
 */

const CASE_NOT_FOUND_MESSAGE = "没有这宗文献案卷";
const TAXONOMY_FORBIDDEN_MESSAGE = "仅系统管理员或本工程管理员有权校准文献案卷分类";

export async function getCaseFacets(
  ctx: LiteratureContext,
  scope: LiteratureProjectScope,
  projectId?: string,
): Promise<LiteratureFacetsView> {
  return ctx.deps.taxonomyRepo.countFacets(ctx.deps.db, { scope, projectId });
}

export async function emitPhaseTransitionIfEscalated(
  ctx: LiteratureContext,
  tx: Tx,
  input: {
    caseRow: LiteratureCaseRow;
    previousIntentGenre: IntentGenre | null;
    projectId: string | null;
    hostNode: string | null;
    triggerEventType: string;
    traceId: string | undefined;
    occurredDate: Date;
    occurredIso: string;
  },
): Promise<boolean> {
  const nextGenre = input.caseRow.intentGenre as IntentGenre;
  if (input.previousIntentGenre === null || input.previousIntentGenre === nextGenre) {
    return false;
  }
  const originIntent = input.caseRow.originIntent as IntentGenre;
  const phaseEntry = await recordPhaseTransitionEntry(tx, {
    caseId: input.caseRow.id,
    projectId: input.projectId,
    hostNode: input.hostNode,
    originIntent,
    fromGenre: input.previousIntentGenre,
    toGenre: nextGenre,
    triggerEventType: input.triggerEventType,
    traceId: input.traceId ?? null,
    occurredAt: input.occurredDate,
  });
  await ctx.emit(
    tx,
    CASE_PHASE_TRANSITIONED,
    {
      entryId: phaseEntry.id,
      caseId: input.caseRow.id,
      caseKey: input.caseRow.caseKey,
      projectId: input.projectId,
      originIntent,
      fromGenre: input.previousIntentGenre,
      toGenre: nextGenre,
      triggerEventType: input.triggerEventType,
      severity: nextGenre === "incident" ? "warn" : "info",
    },
    {
      subject: input.caseRow.id,
      ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
      occurredAt: input.occurredIso,
    },
  );
  return true;
}

export async function calibrateCaseTaxonomy(
  ctx: LiteratureContext,
  caller: LiteratureCaller,
  caseId: string,
  input: UpdateLiteratureCaseTaxonomyInput,
  traceId: string | undefined,
): Promise<{ case: LiteratureCaseSummary }> {
  const { db, repo, taxonomyRepo, inspect, isProjectAdmin } = ctx.deps;
  const caseRow = await repo.findCaseById(db, caseId);
  if (caseRow === undefined || !(await isCaseVisibleToCaller(ctx, caller, caseRow))) {
    throw new LiteratureError(404, "not_found", CASE_NOT_FOUND_MESSAGE);
  }

  if (!caller.isAdmin) {
    const allowed =
      caseRow.projectId !== null && (await isProjectAdmin(caseRow.projectId, caller.id));
    if (!allowed) {
      throw new LiteratureError(403, literatureErrorCodes.forbidden, TAXONOMY_FORBIDDEN_MESSAGE);
    }
  }

  let normalizedDomain: string | undefined;
  let redacted = false;
  if (input.businessDomain !== undefined) {
    const validated = validateBusinessDomain(input.businessDomain);
    if (!validated.ok) {
      throw new LiteratureError(400, "invalid_request", validated.message, {
        field: "businessDomain",
      });
    }
    const checked = inspect(validated.value, "in", caseRow.projectId ?? ZERO_PROJECT_ID);
    if (checked.verdict === "blocked") {
      throw new LiteratureError(
        422,
        literatureErrorCodes.textBlocked,
        "安检拦截了业务职能域：包含禁止写入的高危凭据内容",
        { hits: checked.hits },
      );
    }
    if (checked.verdict === "redacted") {
      redacted = true;
      const revalidated = validateBusinessDomain(checked.text);
      if (!revalidated.ok) {
        throw new LiteratureError(400, "invalid_request", revalidated.message, {
          field: "businessDomain",
        });
      }
      normalizedDomain = revalidated.value;
    } else {
      normalizedDomain = validated.value;
    }
  }

  const mergedDomains = mergeCalibratedBusinessDomains(
    caseRow.businessDomains,
    normalizedDomain,
    caseRow.businessDomain,
  );
  const nextBusinessDomain = mergedDomains.businessDomain;
  const nextBusinessDomains = mergedDomains.businessDomains;
  const currentDomains = normalizeBusinessDomains(caseRow.businessDomains, caseRow.businessDomain);
  const domainsUnchanged =
    nextBusinessDomains.length === currentDomains.length &&
    nextBusinessDomains.every((d, idx) => d === currentDomains[idx]);
  const nextIntentGenre: IntentGenre = input.intentGenre ?? (caseRow.intentGenre as IntentGenre);

  if (
    caseRow.taxonomyOverridden &&
    nextBusinessDomain === caseRow.businessDomain &&
    domainsUnchanged &&
    nextIntentGenre === caseRow.intentGenre
  ) {
    const objectsByCase = await taxonomyRepo.listObjectsForCases(db, [caseRow.id]);
    return {
      case: toLiteratureCaseSummary(caseRow, objectsByCase.get(caseRow.id) ?? []),
    };
  }

  const now = ctx.now();
  const nowIso = now.toISOString();
  const updated = await db.transaction(async (tx) => {
    const nextCase = await taxonomyRepo.updateCaseTaxonomy(tx, caseRow.id, {
      businessDomain: nextBusinessDomain,
      businessDomains: nextBusinessDomains,
      intentGenre: nextIntentGenre,
      at: now,
    });
    if (nextCase === undefined) return undefined;

    await ctx.emit(
      tx,
      CASE_TAXONOMY_UPDATED,
      {
        caseId: caseRow.id,
        caseKey: caseRow.caseKey,
        projectId: caseRow.projectId,
        businessDomain: nextBusinessDomain,
        intentGenre: nextIntentGenre,
        previousBusinessDomain: caseRow.businessDomain,
        previousIntentGenre: caseRow.intentGenre as IntentGenre,
        actorId: caller.id,
        redacted,
      },
      { subject: caseRow.id, traceId, occurredAt: nowIso },
    );
    return nextCase;
  });

  if (updated === undefined) {
    throw new LiteratureError(404, "not_found", CASE_NOT_FOUND_MESSAGE);
  }
  ctx.deps.eventLog.notify();
  const objectsByCase = await taxonomyRepo.listObjectsForCases(db, [updated.id]);
  return {
    case: toLiteratureCaseSummary(updated, objectsByCase.get(updated.id) ?? []),
  };
}
