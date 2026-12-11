import type { paths } from "@nexus/api-client";
import type { FieldErrors } from "./field-errors.ts";

/**
 * 文献馆外部信号源 nx_lit_ 256 位 Bearer 令牌表单校验与接入示例（2026-12-11 T-0122，设计 3A §4.1）。
 */

type TokensListOk = NonNullable<
  paths["/api/v1/literature/tokens"]["get"]["responses"][200]
>["content"]["application/json"];
type IssuedTokenOk = NonNullable<
  paths["/api/v1/literature/tokens"]["post"]["responses"][201]
>["content"]["application/json"];

export type LiteratureToken = TokensListOk["tokens"][number];
export type IssuedLiteratureToken = IssuedTokenOk;

export type LiteratureTokenField = "source" | "name" | "rateLimitPerMinute" | "dailyLimit";

export interface LiteratureTokenDraft {
  source: string;
  name: string;
  defaultProjectId: string;
  rateLimitPerMinute: string;
  dailyLimit: string;
}

export interface ParsedLiteratureTokenDraft {
  source: string;
  name: string;
  defaultProjectId: string | null;
  rateLimitPerMinute: number | null;
  dailyLimit: number | null;
}

const SOURCE_RE = /^[a-z][a-z0-9-]{1,47}$/;

function parseOptionalIntRange(
  raw: string,
  min: number,
  max: number,
  label: string,
): { value: number | null; error?: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { value: null };
  if (!/^\d+$/.test(trimmed)) return { value: null, error: `${label}须为 ${min} 到 ${max} 的整数` };
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return { value: null, error: `${label}须在 ${min} 到 ${max} 之间` };
  }
  return { value: num };
}

export function parseLiteratureTokenDraft(draft: LiteratureTokenDraft): {
  parsed?: ParsedLiteratureTokenDraft;
  errors: FieldErrors<LiteratureTokenField>;
} {
  const errors: FieldErrors<LiteratureTokenField> = {};
  const source = draft.source.trim();
  if (!SOURCE_RE.test(source)) {
    errors.source = "信号源标识须为 2 到 48 位小写字母、数字或连字符，且以小写字母开头";
  }
  const name = draft.name.trim();
  if (name.length === 0) {
    errors.name = "请输入令牌名称";
  } else if ([...name].length > 64) {
    errors.name = "令牌名称最多 64 个字符";
  }
  const minute = parseOptionalIntRange(draft.rateLimitPerMinute, 1, 1000, "每分钟限频");
  if (minute.error !== undefined) errors.rateLimitPerMinute = minute.error;
  const daily = parseOptionalIntRange(draft.dailyLimit, 1, 50_000, "每日限额");
  if (daily.error !== undefined) errors.dailyLimit = daily.error;

  if (
    errors.source !== undefined ||
    errors.name !== undefined ||
    errors.rateLimitPerMinute !== undefined ||
    errors.dailyLimit !== undefined
  ) {
    return { errors };
  }

  return {
    parsed: {
      source,
      name,
      defaultProjectId: draft.defaultProjectId === "" ? null : draft.defaultProjectId,
      rateLimitPerMinute: minute.value,
      dailyLimit: daily.value,
    },
    errors: {},
  };
}

export function formatLiteratureTokenLimits(token: LiteratureToken): string {
  const perMin =
    token.rateLimitPerMinute === null ? "分钟不限" : `${String(token.rateLimitPerMinute)} 次/分`;
  const perDay =
    token.dailyLimit === null
      ? `今日已入库 ${String(token.usedToday)} 条（日不限）`
      : `今日 ${String(token.usedToday)} / ${String(token.dailyLimit)} 条`;
  return `${perMin} · ${perDay}`;
}

export function buildLiteratureIngestExample(origin: string, source: string = "kuma-bridge") {
  const base = origin === "" ? "http://127.0.0.1:4260" : origin;
  const url = `${base}/api/v1/literature/ingest`;
  const body = JSON.stringify(
    {
      source,
      externalId: `${source}-demo-001`,
      kind: "kuma.service.down",
      severity: "critical",
      title: "生产节点服务连续两次探测无响应",
    },
    null,
    2,
  );
  return {
    url,
    curl: `curl -X POST "${url}" -H "Authorization: Bearer nx_lit_<明文令牌>" -H "Content-Type: application/json" -d '${body}'`,
  };
}
