import { LiteratureError, literatureErrorCodes } from "./codes.ts";
import { CASE_TAGGED } from "./events.ts";
import { normalizeBusinessDomains } from "./phase-matrix.ts";
import type { LiteratureCaseRow, LiteratureEntryRow } from "./schema.ts";
import type { IntentGenre, LiteratureCaseObjectView } from "./schemas-taxonomy.ts";
import {
  toLiteratureCaseFeedbackView,
  toLiteratureCaseSummary,
  toLiteratureEntryView,
  type FeedbackVerdict,
  type LiteratureCaseFeedbackView,
  type LiteratureCaseSummary,
  type LiteratureCaseWhyView,
  type LiteratureEntryView,
  type LiteratureSeverity,
  type TagLiteratureCaseFeedbackInput,
} from "./schemas.ts";
import { ZERO_PROJECT_ID, type LiteratureCaller, type LiteratureContext } from "./shared.ts";

/**
 * /why 四层（L1..L4）因果溯源组装与人工现实反馈打标用例
 * （2026-12-10 T-0120，2026-12-11 T-0125 附带三层分类与 OCEL 多锚点对象）。
 * 按产品负责人裁决，本期仅做 valid / false_positive 打标留痕与检索筛选，不做「连续 3 次误报自动停规则」。
 */

export function buildCaseWhyView(
  caseRow: LiteratureCaseRow,
  entries: readonly LiteratureEntryRow[],
  objects: readonly LiteratureCaseObjectView[] = [],
): LiteratureCaseWhyView {
  const signal: LiteratureEntryView[] = [];
  const judgment: LiteratureEntryView[] = [];
  const decision: LiteratureEntryView[] = [];
  const outcome: LiteratureEntryView[] = [];

  for (const row of entries) {
    const view = toLiteratureEntryView(row);
    switch (view.causalLayer) {
      case "L1_signal":
        signal.push(view);
        break;
      case "L2_judgment":
        judgment.push(view);
        break;
      case "L3_decision":
        decision.push(view);
        break;
      case "L4_outcome":
        outcome.push(view);
        break;
    }
  }

  return {
    caseId: caseRow.id,
    caseKey: caseRow.caseKey,
    title: caseRow.title,
    projectId: caseRow.projectId,
    hostNode: caseRow.hostNode,
    severity: caseRow.severity as LiteratureSeverity,
    businessDomain: caseRow.businessDomain,
    businessDomains: normalizeBusinessDomains(caseRow.businessDomains, caseRow.businessDomain),
    originIntent: caseRow.originIntent as IntentGenre,
    intentGenre: caseRow.intentGenre as IntentGenre,
    taxonomyOverridden: caseRow.taxonomyOverridden,
    objects: [...objects],
    feedbackVerdict: (caseRow.feedbackVerdict as FeedbackVerdict | null) ?? null,
    feedbackNote: caseRow.feedbackNote,
    layers: {
      signal,
      judgment,
      decision,
      outcome,
    },
  };
}

export async function isCaseVisibleToCaller(
  ctx: LiteratureContext,
  caller: LiteratureCaller,
  caseRow: LiteratureCaseRow,
): Promise<boolean> {
  if (caller.isAdmin) return true;
  if (caseRow.projectId === null) return false;
  return ctx.deps.canEditProject(caller, caseRow.projectId);
}

export async function tagCaseFeedback(
  ctx: LiteratureContext,
  caller: LiteratureCaller,
  caseId: string,
  input: TagLiteratureCaseFeedbackInput,
  traceId: string | undefined,
): Promise<{ case: LiteratureCaseSummary; feedback: LiteratureCaseFeedbackView } | undefined> {
  const { db, repo, inspect, isProjectAdmin } = ctx.deps;
  const caseRow = await repo.findCaseById(db, caseId);
  if (caseRow === undefined) return undefined;

  if (!(await isCaseVisibleToCaller(ctx, caller, caseRow))) {
    return undefined;
  }

  if (!caller.isAdmin) {
    const allowed =
      caseRow.projectId !== null && (await isProjectAdmin(caseRow.projectId, caller.id));
    if (!allowed) {
      throw new LiteratureError(
        403,
        literatureErrorCodes.forbidden,
        "仅系统管理员或本工程管理员有权对文献案卷标注现实反馈",
      );
    }
  }

  const rawNote = (input.note ?? "").trim();
  const checkedNote = inspect(rawNote, "in", caseRow.projectId ?? ZERO_PROJECT_ID);
  if (checkedNote.verdict === "blocked") {
    throw new LiteratureError(
      422,
      literatureErrorCodes.textBlocked,
      "安检拦截了反馈备注：包含禁止写入的凭据内容",
      { hits: checkedNote.hits },
    );
  }
  const redacted = checkedNote.verdict === "redacted";
  const now = ctx.now();
  const nowIso = now.toISOString();

  const updated = await db.transaction(async (tx) => {
    const nextCase = await repo.updateCaseFeedback(tx, caseRow.id, {
      verdict: input.verdict,
      note: checkedNote.text,
      actorId: caller.id,
      at: now,
    });
    if (nextCase === undefined) return undefined;

    const feedbackRow = await repo.insertCaseFeedback(tx, {
      caseId: caseRow.id,
      verdict: input.verdict,
      note: checkedNote.text,
      actorId: caller.id,
      createdAt: now,
    });

    await ctx.emit(
      tx,
      CASE_TAGGED,
      {
        caseId: caseRow.id,
        caseKey: caseRow.caseKey,
        projectId: caseRow.projectId,
        verdict: input.verdict,
        actorId: caller.id,
        redacted,
      },
      { subject: caseRow.id, traceId, occurredAt: nowIso },
    );

    return { nextCase, feedbackRow };
  });

  if (updated === undefined) return undefined;
  ctx.deps.eventLog.notify();
  const objectsByCase = await ctx.deps.taxonomyRepo.listObjectsForCases(db, [updated.nextCase.id]);

  return {
    case: toLiteratureCaseSummary(updated.nextCase, objectsByCase.get(updated.nextCase.id) ?? []),
    feedback: toLiteratureCaseFeedbackView(updated.feedbackRow),
  };
}
