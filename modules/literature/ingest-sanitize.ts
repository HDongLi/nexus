import { LiteratureError, literatureErrorCodes } from "./codes.ts";
import { hasNul, type IngestLiteratureEventInput } from "./schemas.ts";
import type { LiteratureInspection, LiteratureInspectionHit } from "./shared.ts";
import { hasForbiddenControlChars, type ExtractedCaseObject } from "./taxonomy.ts";

/**
 * R223 外部入库事件递归 9 类凭据安检与多锚点对象清洗（2026-12-11 T-0125，设计 §3.2）：
 * 保留全部 UTF-8 中文；命中可脱敏凭据自动替换为脱敏占位并置 redacted=true；
 * 命中高危禁止入库凭据抛出 422 literature_text_blocked（由调用方退还当日配额）。
 */

interface SanitizeAcc {
  redacted: boolean;
  blocked: boolean;
  hits: LiteratureInspectionHit[];
}

function mergeHitList(hits: readonly LiteratureInspectionHit[]): LiteratureInspectionHit[] {
  const counts = new Map<string, number>();
  for (const h of hits) {
    counts.set(h.type, (counts.get(h.type) ?? 0) + h.count);
  }
  return [...counts.entries()].map(([type, count]) => ({ type, count }));
}

function sanitizeValue(
  value: unknown,
  inspect: LiteratureInspection,
  projectId: string,
  acc: SanitizeAcc,
  depth: number,
): unknown {
  if (depth > 8) return "[MAX_DEPTH]";
  if (typeof value === "string") {
    if (hasNul(value)) {
      throw new LiteratureError(400, "invalid_request", "属性文本不能包含空字符");
    }
    const res = inspect(value, "in", projectId);
    if (res.hits.length > 0) acc.hits.push(...res.hits);
    if (res.verdict === "blocked") {
      acc.blocked = true;
      return value;
    }
    if (res.verdict === "redacted") {
      acc.redacted = true;
    }
    return res.text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, inspect, projectId, acc, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (hasNul(k)) {
        throw new LiteratureError(400, "invalid_request", "属性键名不能包含空字符");
      }
      out[k] = sanitizeValue(v, inspect, projectId, acc, depth + 1);
    }
    return out;
  }
  return value;
}

export interface SanitizedIngestPayload {
  safeTitle: string;
  safeSummary: string;
  safeAttributes: Record<string, unknown>;
  safeExplicitObjects: ExtractedCaseObject[];
  redacted: boolean;
}

export function sanitizeIngestPayload(
  input: IngestLiteratureEventInput,
  inspect: LiteratureInspection,
  inspectProject: string,
): SanitizedIngestPayload {
  const acc: SanitizeAcc = { redacted: false, blocked: false, hits: [] };
  const safeTitle = sanitizeValue(input.title, inspect, inspectProject, acc, 0) as string;
  const safeSummary = sanitizeValue(input.summary ?? "", inspect, inspectProject, acc, 0) as string;
  const safeAttributes = sanitizeValue(
    input.attributes ?? {},
    inspect,
    inspectProject,
    acc,
    0,
  ) as Record<string, unknown>;

  const safeExplicitObjects: ExtractedCaseObject[] = [];
  for (const obj of input.objects ?? []) {
    const inspectedId = sanitizeValue(obj.objectId, inspect, inspectProject, acc, 0) as string;
    const inspectedLabel = sanitizeValue(
      obj.label ?? "",
      inspect,
      inspectProject,
      acc,
      0,
    ) as string;
    if (!acc.blocked) {
      const trimmedId = inspectedId.trim();
      const trimmedLabel = inspectedLabel.trim();
      if (
        trimmedId === "" ||
        trimmedId.length > 160 ||
        /\s/u.test(trimmedId) ||
        hasForbiddenControlChars(trimmedId) ||
        hasForbiddenControlChars(trimmedLabel)
      ) {
        throw new LiteratureError(400, "invalid_request", "锚点对象标识或标签格式不合法");
      }
      safeExplicitObjects.push({
        objectType: obj.objectType,
        objectId: trimmedId,
        label: trimmedLabel.slice(0, 200),
      });
    }
  }

  if (acc.blocked) {
    throw new LiteratureError(
      422,
      literatureErrorCodes.textBlocked,
      "安检拦截了外部入库事件：包含禁止入库的高危凭据内容",
      { hits: mergeHitList(acc.hits) },
    );
  }

  return {
    safeTitle,
    safeSummary,
    safeAttributes,
    safeExplicitObjects,
    redacted: acc.redacted,
  };
}
