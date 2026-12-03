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
 * - named-secret 是宽式子的代表，所以它带防误杀三件（2026-12-03 T-0095 收紧，规格 IN-21、设计 12「named-secret 的收紧」）：
 *   ① 值是 12 个以上**不含空白**的可打印 ASCII（`[!-~]{12,}`，原先是 `[ -~]{12,}`）——英文报错整句带空格，从此进不来；
 *   ② 名字里有一个凭据类的词（按 `_`、数字、大小写的边界切段，至少一段整段等于 password、pwd、secret、token、key 之类，见 isCredentialName）；
 *   ③ 名字不是报错的类名（最后一段不是 error、exception、warning——`KeyError: '…'` 不加这一条会中第 ② 条）。
 *   另有「值里不带中文」那一件（containsCjk）：值段收窄成不含空白的 ASCII 之后它自然成立，留着不碍事。
 *   被 ② ③ 放过的候选不白扫：扫描位置退回值段的开头（2026-12-03 审查 review-12 的 D-01）——同一行里跟在
 *   「非凭据名:」后面的 `password=…`、网址里的 `?token=…` 照旧命中；名字 authorization 也算凭据名，值前可带 `Bearer `、`Basic `。
 *   不认的（同收紧前）：JSON 的 `"名字": "值"`、复数（tokens、keys）、表外的词（pass、dsn）、引号里带空格的口令短语（裁决 5）。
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
      // 形如 name: "value" / name = value / name='value'；值至少 12 个连续、不含空白的可打印 ASCII（三件的第 ① 件）。
      // 名字进捕获组：第 ② ③ 件（名字里有凭据类的词、不是报错的类名）和「值里不带中文」在 redact 里再验一遍。
      // 值前面可以有认证方案的 `Bearer ` 或 `Basic `（2026-12-03 审查 review-12 的 D-01，编排者裁；方案名的首字母
      // 大小写都认，复核的 D-07）：不透明令牌和基本认证的值带一个空格的前缀，值段不许空白时单独认不出来。
      // 前缀进第二个捕获组：带前缀的值还要「像令牌」（redact 里再验，复核的 D-06）。
      /\b([A-Za-z][A-Za-z0-9_]{2,32})\s*[=:]\s*["']?((?:[Bb]earer|[Bb]asic)\s+)?([!-~]{12,})["']?/g,
  },
];

/** 名字里算「凭据类」的词（整段相等才算，不做子串：keyboard、monkey 不算）。不分大小写。 */
const CREDENTIAL_WORDS = new Set([
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "secret",
  "token",
  "key",
  "credential",
  // 请求头那个名字自己就是凭据（`Authorization: Bearer …`），2026-12-03 审查 review-12 的 D-01 之后加的。
  "authorization",
]);
/** 报错的类名：名字的最后一段是它的不算（`KeyError: '…'`、`TypeError: …`、`Exception: …`）。 */
const ERROR_WORDS = new Set(["error", "exception", "warning"]);

/**
 * 名字按 `_`、数字、大小写的边界切成段，都转成小写：`apiKey` 得 `api`、`key`；`AWS_SECRET_ACCESS_KEY` 得四段；
 * `KeyError` 得 `key`、`error`。
 */
export function nameSegments(name: string): string[] {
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
      // 小写后面跟大写：camelCase 的边界。
      if (ch >= "A" && ch <= "Z" && previous >= "a" && previous <= "z") flush();
      current += ch;
    }
    previous = ch;
  }
  flush();
  return segments;
}

/** 三件的第 ② ③ 件：名字里至少一段整段等于凭据类的词，且最后一段不是报错的类名。 */
export function isCredentialName(name: string): boolean {
  const segments = nameSegments(name);
  const last = segments.at(-1);
  if (last === undefined || ERROR_WORDS.has(last)) return false;
  return segments.some((segment) => CREDENTIAL_WORDS.has(segment));
}

/** 判断一段「值」里有没有中日韩文字（防误杀第二件）。平假名、片假名、谚文、汉字都算。 */
function containsCjk(value: string): boolean {
  // 区间按码点表写全：谚文、汉字、假名、半宽片假名都在内，防误杀不看语种。
  return /[ᄀ-鿿가-힯豈-﫿ｦ-ﾝ]/.test(value);
}

/**
 * 带认证方案前缀的值要像凭据（2026-12-03 审查复核的 D-06、D-08）：
 * - Bearer：像令牌——至少一个不是字母的字符（数字、点、下划线……），否则 `Bearer authentication is required`
 *   里那个英文单词也被当成值；
 * - Basic：像 base64 的「用户:口令」——能严格解开（解开后重新编码回到原样）、解开之后有冒号。不给它设
 *   「有非字母字符」那道门：`user:pass` 的 base64 恰好全是字母，那道门会放过它。
 */
function looksLikePrefixedCredential(prefix: string, value: string): boolean {
  if (/^basic\s+$/i.test(prefix)) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return false;
    const decoded = Buffer.from(value, "base64");
    return decoded.toString("base64") === value && decoded.toString("latin1").includes(":");
  }
  return /[^A-Za-z]/.test(value);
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
      if (rule.type === "named-secret" && found[1] !== undefined) {
        // 放过一个候选时把扫描位置退回到值段的开头（2026-12-03 审查 review-12 的 D-01）：`/g` 式子的 lastIndex
        // 这时已经过了整个候选，可值段自己就可能是「凭据=值」——`Error: password=…`、`config error: DB_PASSWORD=…`；
        // 网址更直接，`https:` 把后面整段连同 `?token=` 吞掉。不退回去，真正的凭据就再也不被扫到：第 4 片靠宽式子
        // 这些都脱敏，收紧（IN-21）不能是退步。值段（连可能有的方案前缀）在候选的末尾，所以按最后一次出现找开头。
        const rewindToValue = (): void => {
          re.lastIndex = found.index + found[0].lastIndexOf(`${found[2] ?? ""}${found[3] ?? ""}`);
        };
        // 防误杀三件的第 ② ③ 件（2026-12-03 收紧，IN-21）：名字不是凭据名、或是报错的类名，整段放过。
        if (!isCredentialName(found[1])) {
          rewindToValue();
          continue;
        }
        // 带方案前缀的值要像凭据（Bearer 像令牌、Basic 像 base64 的「用户:口令」）：否则
        // `Authorization: Basic authentication is required` 里那个英文单词也被当成值（审查复核的 D-06、D-08）。
        if (
          found[2] !== undefined &&
          found[3] !== undefined &&
          !looksLikePrefixedCredential(found[2], found[3])
        ) {
          rewindToValue();
          continue;
        }
        // 「值里不带中文」那一件：值段里带中日韩文字的整段放过，不算命中（规格 A-30）。
        if (found[3] !== undefined && containsCjk(found[3])) {
          rewindToValue();
          continue;
        }
      }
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
