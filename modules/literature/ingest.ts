import { randomUUID } from "node:crypto";
import { LiteratureError, isUniqueViolation, literatureErrorCodes } from "./codes.ts";
import { TELEMETRY_INGESTED } from "./events.ts";
import { sanitizeIngestPayload, type SanitizedIngestPayload } from "./ingest-sanitize.ts";
import type { IngestLiteratureEventInput, IngestLiteratureEventResponse } from "./schemas.ts";
import { ZERO_PROJECT_ID, type LiteratureContext } from "./shared.ts";
import { emitPhaseTransitionIfEscalated } from "./taxonomy-admin.ts";
import {
  classifyCaseIntentGenre,
  deriveCaseBusinessDomain,
  extractCaseObjectsFromIngest,
} from "./taxonomy.ts";
import {
  secondsUntilNextUtcDay,
  secondsUntilNextUtcMinute,
  utcDayOf,
  utcMinuteOf,
} from "./tokens.ts";

/**
 * R223 外部机器事件入库流水线（2026-12-10 T-0120，2026-12-11 T-0125 扩展三层分类与 OCEL 多锚点）：
 * 1. 事件源一致性核验（请求体显式 source 不符回 403 literature_source_mismatch）；
 * 2. 单行 FOR UPDATE 分钟/日两级限频（超限回 429 literature_rate_limited 带 Retry-After）；
 * 3. 事务外只读解析关联工程与门户业务域，并递归过 inspection.inspect 9 类凭据脱敏/422 拦截；
 * 4. (source, externalId) 幂等去重（重复退还当日配额并回 200 deduplicated: true）；
 * 5. 首次写入单事务归卷、挂接多锚点对象、追加 L1_signal 条目并发射 literature.telemetry.ingested。
 */

export interface AuthenticatedLiteratureToken {
  id: string;
  source: string;
  name: string;
  defaultProjectId: string | null;
}

export interface IngestOutcome {
  status: 200 | 201;
  body: IngestLiteratureEventResponse;
}

async function tryRefundDaily(
  ctx: LiteratureContext,
  tokenId: string,
  dayKey: string,
  traceId: string | undefined,
): Promise<void> {
  try {
    await ctx.deps.tokensRepo.refundDailyCount(ctx.deps.db, tokenId, dayKey);
  } catch (err: unknown) {
    ctx.deps.log.error({ err, tokenId, dayKey, traceId }, "退还文献馆事件源令牌当日配额失败");
  }
}

export async function ingestExternalEvent(
  ctx: LiteratureContext,
  auth: AuthenticatedLiteratureToken,
  input: IngestLiteratureEventInput,
  traceId: string | undefined,
): Promise<IngestOutcome> {
  const { db, repo, tokensRepo, inspect } = ctx.deps;

  if (input.source !== undefined && input.source !== auth.source) {
    throw new LiteratureError(
      403,
      literatureErrorCodes.sourceMismatch,
      `请求事件源 ${input.source} 与当前令牌绑定事件源 ${auth.source} 不一致`,
    );
  }

  // 1. 单行 FOR UPDATE 核验并预占分钟/日两级配额
  const dayKey = await db.transaction(async (tx) => {
    const row = await tokensRepo.findByIdForUpdate(tx, auth.id);
    if (row === undefined) {
      throw new LiteratureError(
        401,
        literatureErrorCodes.tokenInvalid,
        "外部事件入库令牌缺失或已吊销",
      );
    }
    const now = ctx.now();
    const minuteKey = utcMinuteOf(now);
    const dayKeyNow = utcDayOf(now);
    const minUsed = row.minuteWindow === minuteKey ? row.minuteCount : 0;
    const dayUsed = row.dailyWindow === dayKeyNow ? row.dailyCount : 0;

    if (row.rateLimitPerMinute !== null && minUsed >= row.rateLimitPerMinute) {
      const retryAfterSeconds = secondsUntilNextUtcMinute(now);
      throw new LiteratureError(
        429,
        literatureErrorCodes.rateLimited,
        "事件源令牌已达每分钟入库上限，请稍后再试",
        { window: "minute", limit: row.rateLimitPerMinute, used: minUsed, retryAfterSeconds },
        retryAfterSeconds,
      );
    }
    if (row.dailyLimit !== null && dayUsed >= row.dailyLimit) {
      const retryAfterSeconds = secondsUntilNextUtcDay(now);
      throw new LiteratureError(
        429,
        literatureErrorCodes.rateLimited,
        "事件源令牌已达当日入库上限，请明日再试",
        { window: "day", limit: row.dailyLimit, used: dayUsed, retryAfterSeconds },
        retryAfterSeconds,
      );
    }

    await tokensRepo.recordUsage(tx, auth.id, {
      minuteWindow: minuteKey,
      minuteCount: minUsed + 1,
      dailyWindow: dayKeyNow,
      dailyCount: dayUsed + 1,
      lastUsedAt: now,
    });
    return dayKeyNow;
  });

  // 2. 事务外只读解析关联工程与门户业务域（防单连接 PGlite 死锁）
  let resolvedProjectId: string | null = null;
  if (input.projectId !== undefined) {
    resolvedProjectId = (await ctx.deps.projectExists(input.projectId)) ? input.projectId : null;
  } else if (input.projectSlug !== undefined) {
    resolvedProjectId = (await ctx.deps.resolveProjectIdBySlug(input.projectSlug)) ?? null;
  } else if (auth.defaultProjectId !== null) {
    resolvedProjectId = (await ctx.deps.projectExists(auth.defaultProjectId))
      ? auth.defaultProjectId
      : null;
  }
  const inheritedProjectDomain =
    resolvedProjectId !== null
      ? await ctx.deps.resolveProjectBusinessDomain(resolvedProjectId)
      : undefined;

  // 3. 递归过 9 类凭据检查件（保留全部 UTF-8 中文，含 objects，命中 blocked 或格式非法退还当日配额）
  let sanitized: SanitizedIngestPayload;
  try {
    sanitized = sanitizeIngestPayload(input, inspect, resolvedProjectId ?? ZERO_PROJECT_ID);
  } catch (err: unknown) {
    await tryRefundDaily(ctx, auth.id, dayKey, traceId);
    throw err;
  }

  const { safeTitle, safeSummary, safeAttributes, safeExplicitObjects, redacted } = sanitized;
  const severity = input.severity ?? "info";
  const occurredIso = input.occurredAt ?? ctx.now().toISOString();
  const occurredDate = new Date(occurredIso);
  const correlationKey = input.correlationKey ?? `ext:${auth.source}:${input.externalId}`;
  const rawHop = safeAttributes.causalHop;
  const causalHop =
    typeof rawHop === "number" && Number.isInteger(rawHop) && rawHop >= 0 ? rawHop : 0;
  const derivedDomain = deriveCaseBusinessDomain({
    explicitDomain: safeAttributes.businessDomain,
    inheritedProjectDomain,
    source: auth.source,
    eventType: input.kind,
    projectId: resolvedProjectId,
  });
  const classifiedGenre = classifyCaseIntentGenre({
    currentGenre: null,
    taxonomyOverridden: false,
    explicitGenre: safeAttributes.intentGenre,
    source: auth.source,
    eventType: input.kind,
    severity,
    externalIngest: true,
    payload: safeAttributes,
  });
  const extractedObjects = extractCaseObjectsFromIngest({
    resolvedProjectId,
    projectSlug: input.projectSlug,
    hostNode: input.hostNode,
    attributes: safeAttributes,
    explicitObjects: safeExplicitObjects,
  });

  // 4. 幂等归卷、挂接多锚点对象、追加 L1_signal 条目并同事务发射 literature.telemetry.ingested
  try {
    const result = await db.transaction(async (tx) => {
      const existing = await repo.findEntryBySourceAndExternalId(tx, auth.source, input.externalId);
      if (existing !== undefined) {
        const existingCase = await repo.findCaseById(tx, existing.caseId);
        return {
          deduplicated: true as const,
          entry: existing,
          caseKey: existingCase?.caseKey ?? correlationKey,
        };
      }

      const { caseRow, previousIntentGenre } = await repo.upsertCaseOnEntry(tx, {
        id: randomUUID(),
        caseKey: correlationKey,
        title: safeTitle,
        projectId: resolvedProjectId,
        hostNode: input.hostNode ?? null,
        primarySource: auth.source,
        latestKind: input.kind,
        severity,
        highConfidenceDomain: derivedDomain.highConfidenceDomain,
        fallbackDomain: derivedDomain.fallbackDomain,
        intentGenreCandidate: classifiedGenre.candidate,
        traceId: input.traceId ?? traceId ?? null,
        occurredAt: occurredDate,
      });

      if (extractedObjects.length > 0) {
        await ctx.deps.taxonomyRepo.upsertCaseObjects(
          tx,
          caseRow.id,
          extractedObjects,
          occurredDate,
        );
      }

      const entry = await repo.insertEntry(tx, {
        caseId: caseRow.id,
        eventId: null,
        source: auth.source,
        externalId: input.externalId,
        eventType: input.kind,
        causalLayer: "L1_signal",
        severity,
        projectId: resolvedProjectId ?? caseRow.projectId,
        hostNode: input.hostNode ?? caseRow.hostNode,
        actorId: null,
        traceId: input.traceId ?? traceId ?? null,
        title: safeTitle,
        summary: safeSummary,
        attributes: safeAttributes,
        redacted,
        occurredAt: occurredDate,
      });

      await ctx.emit(
        tx,
        TELEMETRY_INGESTED,
        {
          entryId: entry.id,
          caseId: caseRow.id,
          caseKey: caseRow.caseKey,
          correlationKey,
          source: auth.source,
          externalId: input.externalId,
          kind: input.kind,
          severity,
          projectId: resolvedProjectId ?? caseRow.projectId,
          projectSlug: input.projectSlug ?? null,
          hostNode: input.hostNode ?? caseRow.hostNode,
          title: safeTitle,
          summary: safeSummary,
          causalHop,
          redacted,
        },
        { subject: caseRow.id, traceId: input.traceId ?? traceId, occurredAt: occurredIso },
      );

      await emitPhaseTransitionIfEscalated(ctx, tx, {
        caseRow,
        previousIntentGenre,
        projectId: resolvedProjectId ?? caseRow.projectId,
        hostNode: input.hostNode ?? caseRow.hostNode,
        triggerEventType: input.kind,
        traceId: input.traceId ?? traceId,
        occurredDate,
        occurredIso,
      });

      return {
        deduplicated: false as const,
        entry,
        caseKey: caseRow.caseKey,
      };
    });

    if (result.deduplicated) {
      await tryRefundDaily(ctx, auth.id, dayKey, traceId);
      return {
        status: 200,
        body: {
          entryId: result.entry.id,
          caseId: result.entry.caseId,
          caseKey: result.caseKey,
          deduplicated: true,
          redacted: result.entry.redacted,
        },
      };
    }

    ctx.deps.eventLog.notify();
    return {
      status: 201,
      body: {
        entryId: result.entry.id,
        caseId: result.entry.caseId,
        caseKey: result.caseKey,
        deduplicated: false,
        redacted: result.entry.redacted,
      },
    };
  } catch (err: unknown) {
    if (isUniqueViolation(err)) {
      await tryRefundDaily(ctx, auth.id, dayKey, traceId);
      const winner = await repo.findEntryBySourceAndExternalId(db, auth.source, input.externalId);
      if (winner !== undefined) {
        const winnerCase = await repo.findCaseById(db, winner.caseId);
        return {
          status: 200,
          body: {
            entryId: winner.id,
            caseId: winner.caseId,
            caseKey: winnerCase?.caseKey ?? correlationKey,
            deduplicated: true,
            redacted: winner.redacted,
          },
        };
      }
    }
    await tryRefundDaily(ctx, auth.id, dayKey, traceId);
    throw err;
  }
}
