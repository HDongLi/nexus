/**
 * 检查件（规格 A-30）：看一段文字里有没有凭据，回答放行、脱敏还是拦截。
 * 这一片接上的实现是规则层——九类高置信的凭据模式，纯函数，不调任何外部服务（设计 04「安检」）。
 * 模型层、配置和管理面归第 8 片：换检查点就是换构造参数，不动这里的调用方。
 *
 * 命中就把命中处换成 `[REDACTED:类型]`，结论是 redacted；没有命中就放行（passed）。
 * 规则层不产生 blocked：拦截留给测试桩和以后的模型层（旧系统的灰区层是一次 6 秒的同步外调，不进新版）。
 * 原文哪里都不留：返回值里只有替换后的文本和命中的元数据（A-32、A-68）。
 */

/** 一类凭据的模式。次序有讲究：前面的先替换，免得后面的宽式子把前面的命中再咬一遍（anthropic-key 在 openai-key 之前）。 */
export interface SecretRule {
  readonly type: string;
  /** 全局式。命中处整体替换。 */
  readonly pattern: RegExp;
}

/**
 * 九类模式（类名沿用旧规则表，设计 04「安检」；式子是本实现定的，见模块卡「规格没写到、实现时定下的」）。
 * - 高置信：式子只在「长得就像一枚凭据」时命中，正常的配置讨论、口令强度的讨论不挨着。
 * - named-secret 是宽式子的代表，所以它带防误杀两件套（值至少 12 个连续 ASCII、值里不带中文），
 *   在 NAMED_SECRET_PATTERN 里体现：「值」这一段是 `[ -~]{12,}`（可打印 ASCII）且由调用方再验一遍不含中文。
 */
export const SECRET_RULES: readonly SecretRule[] = [
  { type: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { type: "openai-key", pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { type: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { type: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { type: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  // JWT 的三段都是 base64url；中段（payload）至少 16 个字符，太短的串不像真的令牌。
  { type: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}\b/g },
  {
    type: "private-key-block",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    type: "named-secret",
    pattern:
      // 形如 name: "value" / name = value / name='value'；值至少 12 个连续可打印 ASCII。
      // 防误杀第二件（值里不带中文）在 redact 里再验一遍：值段含 CJK 的不命中（规格 A-30）。
      /\b[A-Za-z][A-Za-z0-9_]{2,32}\s*[=:]\s*["']?([ -~]{12,})["']?/g,
  },
];

/** 判断一段「值」里有没有中日韩文字（防误杀第二件）。平假名、片假名、谚文、汉字都算。 */
function containsCjk(value: string): boolean {
  // 区间按码点表写全：谚文、汉字、假名、半宽片假名都在内，防误杀不看语种。
  return /[ᄀ-鿿가-힯豈-﫿ｦ-ﾝ]/.test(value);
}

/** 一处命中：类型和次数。原值与位置不返回——脱敏版之外，原文哪里都不留（规格 A-32）。 */
export interface InspectionHit {
  readonly type: string;
  readonly count: number;
}

export type InspectionVerdict = "passed" | "redacted" | "blocked";

export interface InspectionResult {
  /** 处理后的文本：放行时与原文相同，脱敏时命中处已换成 [REDACTED:类型]。 */
  readonly text: string;
  readonly hits: readonly InspectionHit[];
  readonly verdict: InspectionVerdict;
}

/**
 * 检查件是构造参数（A-30）。发消息（进方向）和收回执（出方向）两条路各调一次。
 * 第二个参数是方向，规则层不用它；模型层（第 8 片）按方向定灵敏度，接口先留好。
 */
export type Inspection = (
  text: string,
  direction: "in" | "out",
  projectId: string,
) => InspectionResult;

/**
 * 规则层的实现：在原文上一次性收齐所有命中、解重叠、按位置替换。
 *
 * 不逐类 replace：前一类替换出来的「[REDACTED:类型]」是后一类（named-secret 的 name:值 形状）的
 * 现成猎物，会把脱敏的记号再咬一遍、凭空多出一次命中（2026-11-29 单元测试实弹）。
 * 一次扫描还有第二个好处：重叠的命中（JWT 在私钥块里）只按位置留一个，早的规则优先。
 */
export const ruleInspection: Inspection = (text, _direction, _projectId) => {
  if (text === "") return { text, hits: [], verdict: "passed" };
  const ruleOrder = new Map(SECRET_RULES.map((rule, index) => [rule.type, index]));
  const spans: Array<{ start: number; end: number; type: string }> = [];
  for (const rule of SECRET_RULES) {
    // 每次扫描用一副新式子：/g 式子的 lastIndex 留在共享的 rule.pattern 上会串台。
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    for (;;) {
      const found = re.exec(text);
      if (found === null) break;
      if (found[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      // named-secret 的防误杀第二件：值段里带中日韩文字的整段放过，不算命中（规格 A-30）。
      if (rule.type === "named-secret" && found[1] !== undefined && containsCjk(found[1])) continue;
      spans.push({ start: found.index, end: found.index + found[0].length, type: rule.type });
    }
  }
  // 位置在前的先占；同一位置的按规则表次序（anthropic 在 openai 之前），再按更长的优先。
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
  return {
    text: out,
    hits,
    verdict: hits.length === 0 ? "passed" : "redacted",
  };
};

/** 命中列表按类型合并（回执逐字段扫时用到：类型一样并成一条）。 */
export function mergeHits(hits: readonly InspectionHit[]): InspectionHit[] {
  const counts = new Map<string, number>();
  for (const hit of hits) counts.set(hit.type, (counts.get(hit.type) ?? 0) + hit.count);
  return [...counts.entries()].map(([type, count]) => ({ type, count }));
}
