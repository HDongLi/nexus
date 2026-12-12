/**
 * 九类敏感凭据同步检查规则层与窄端口定义（2026-12-11 T-0127，设计 §1.5 & §3.1.3）。
 *
 * 为严守「modules/mcp-gateway 与 modules/sessions 互不 import」的单向解耦约束，
 * 本模块以构造参数接收组合根注入的 inspect（来自 modules/inspection），并内置同构的九类高置信凭据纯函数作为
 * 缺省检查件与持久库写入兜底（即使全局安检闸在运行期临时关闭，亦绝不允许明文私钥或厂商令牌写入 Skill/命令行持久表）。
 */

export interface McpInspectionHit {
  readonly type: string;
  readonly count: number;
}

export type McpInspectionVerdict = "passed" | "redacted" | "blocked";

export interface McpInspectionResult {
  readonly text: string;
  readonly hits: readonly McpInspectionHit[];
  readonly verdict: McpInspectionVerdict;
}

export type McpGatewayInspection = (
  text: string,
  direction: "in" | "out",
  projectId: string,
) => McpInspectionResult;

interface CredentialRule {
  readonly type: string;
  readonly pattern: RegExp;
}

const CREDENTIAL_RULES: readonly CredentialRule[] = [
  { type: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { type: "openai-key", pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { type: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { type: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { type: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { type: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}\b/g },
  {
    type: "private-key-block",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    type: "named-secret",
    pattern:
      /\b([A-Za-z][A-Za-z0-9_]{2,32})\s*[=:]\s*["']?((?:[Bb]earer|[Bb]asic)\s+)?([!-~]{12,})["']?/g,
  },
];

const CREDENTIAL_WORDS = new Set([
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "secret",
  "token",
  "key",
  "credential",
  "authorization",
]);

const ERROR_WORDS = new Set(["error", "exception", "warning"]);

function nameSegments(name: string): string[] {
  const segments: string[] = [];
  let current = "";
  let previous = "";
  const flush = (): void => {
    if (current !== "") segments.push(current.toLowerCase());
    current = "";
  };
  for (const ch of name) {
    if (!/[A-Za-z]/.test(ch)) {
      flush();
    } else {
      if (ch >= "A" && ch <= "Z" && previous >= "a" && previous <= "z") flush();
      current += ch;
    }
    previous = ch;
  }
  flush();
  return segments;
}

function isCredentialName(name: string): boolean {
  const segments = nameSegments(name);
  const last = segments.at(-1);
  if (last === undefined || ERROR_WORDS.has(last)) return false;
  return segments.some((segment) => CREDENTIAL_WORDS.has(segment));
}

function containsCjk(value: string): boolean {
  return /[ᄀ-鿿가-힯豈-﫿ｦ-ﾝ]/.test(value);
}

function looksLikePrefixedCredential(prefix: string, value: string): boolean {
  if (/^basic\s+$/i.test(prefix)) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return false;
    const decoded = Buffer.from(value, "base64");
    return decoded.toString("base64") === value && decoded.toString("latin1").includes(":");
  }
  return /[^A-Za-z]/.test(value);
}

/** 九类高置信凭据纯函数检查：不调外部服务，一次扫描解重叠并替换为 [REDACTED:<type>]。 */
export const builtinCredentialInspection: McpGatewayInspection = (text) => {
  if (text === "") return { text, hits: [], verdict: "passed" };
  const ruleOrder = new Map(CREDENTIAL_RULES.map((rule, index) => [rule.type, index]));
  const spans: Array<{ start: number; end: number; type: string }> = [];
  for (const rule of CREDENTIAL_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    for (;;) {
      const found = re.exec(text);
      if (found === null) break;
      if (found[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      if (rule.type === "named-secret" && found[1] !== undefined) {
        const rewind = (): void => {
          re.lastIndex = found.index + found[0].lastIndexOf(`${found[2] ?? ""}${found[3] ?? ""}`);
        };
        if (!isCredentialName(found[1])) {
          rewind();
          continue;
        }
        if (
          found[2] !== undefined &&
          found[3] !== undefined &&
          !looksLikePrefixedCredential(found[2], found[3])
        ) {
          rewind();
          continue;
        }
        if (found[3] !== undefined && containsCjk(found[3])) {
          rewind();
          continue;
        }
      }
      spans.push({ start: found.index, end: found.index + found[0].length, type: rule.type });
    }
  }
  spans.sort(
    (a, b) =>
      a.start - b.start ||
      (ruleOrder.get(a.type) ?? 0) - (ruleOrder.get(b.type) ?? 0) ||
      b.end - a.end,
  );
  const picked: Array<{ start: number; end: number; type: string }> = [];
  let cursor = -1;
  for (const span of spans) {
    if (span.start < cursor) continue;
    picked.push(span);
    cursor = span.end;
  }
  const counts = new Map<string, number>();
  let out = "";
  let copied = 0;
  for (const span of picked) {
    out += text.slice(copied, span.start) + `[REDACTED:${span.type}]`;
    copied = span.end;
    counts.set(span.type, (counts.get(span.type) ?? 0) + 1);
  }
  out += text.slice(copied);
  const hits = [...counts.entries()].map(([type, count]) => ({ type, count }));
  return { text: out, hits, verdict: hits.length === 0 ? "passed" : "redacted" };
};

/** 合并多段扫描的命中列表，按凭据类型累加计数。 */
export function mergeInspectionHits(hits: readonly McpInspectionHit[]): McpInspectionHit[] {
  const counts = new Map<string, number>();
  for (const hit of hits) {
    counts.set(hit.type, (counts.get(hit.type) ?? 0) + hit.count);
  }
  return [...counts.entries()].map(([type, count]) => ({ type, count }));
}
