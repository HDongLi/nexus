/**
 * 纯叶子校验与规范化小件（GW-02、GW-10、GW-11、GW-18、GW-19，2026-12-06）。
 * 单独成叶子文件避免 schemas.ts 与 rules.ts 成环（照 modules/inspection/url.ts 先例）。
 */

export const URL_RULE = "地址须为 http 或 https 绝对地址，不带账号口令、查询串或片段";
export const URL_TOO_LONG = "地址超过 2048 个字符";
export const CONTROL_CHAR_RE = /\p{Cc}/u;
export const SLUG_LOWER_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const SLUG_INPUT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/;
export const APP_SLUG_LOWER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const APP_SLUG_INPUT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const API_KEY_ENV_VAR_RE = /^AI_GATEWAY_KEY_[A-Z0-9_]{1,64}$/;

/** 码点数（一个四字节字符算一个）。 */
export const codepoints = (text: string): number => [...text].length;

/** 截断至最多 max 个 Unicode 码点。 */
export function truncateCodepoints(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** 是否含 ASCII 控制字符（含 NUL \u0000 与 DEL \u007f）。 */
export const hasControlChars = (text: string): boolean => CONTROL_CHAR_RE.test(text);

/** 校验展示名/供应商名：无控制字符，去首尾空白后 1–64 码点（GW-02、GW-10、GW-28）。 */
export function isValidName(value: string): boolean {
  if (hasControlChars(value)) return false;
  const trimmed = value.trim();
  const len = codepoints(trimmed);
  return len >= 1 && len <= 64;
}

/** 校验备注：无控制字符，至多 120 码点（GW-02、GW-19）。 */
export function isValidNote(value: string): boolean {
  return !hasControlChars(value) && codepoints(value) <= 120;
}

/** 校验模型名入参：无控制字符，去首尾空白后 1–160 码点且不含空白（GW-10、GW-19）。 */
export function isValidModelInput(value: string): boolean {
  if (hasControlChars(value)) return false;
  const trimmed = value.trim();
  const len = codepoints(trimmed);
  return len >= 1 && len <= 160 && !/\s/.test(trimmed);
}

/** 校验凭据环境变量名：空串（无密钥直连）或 ^AI_GATEWAY_KEY_[A-Z0-9_]{1,64}$（GW-11）。 */
export function isValidApiKeyEnvVar(value: string): boolean {
  return value === "" || API_KEY_ENV_VAR_RE.test(value);
}

/** 校验上游根地址（GW-10）：http/https 绝对地址、≤2048 码点、无账号口令/查询串/片段/空白与控制字符。 */
export function baseUrlProblem(value: string, maxCodepoints = 2048): string | undefined {
  if (codepoints(value) > maxCodepoints) return URL_TOO_LONG;
  if (!/^https?:\/\//i.test(value) || /[\s\p{Cc}]/u.test(value)) return URL_RULE;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return URL_RULE;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return URL_RULE;
  if (parsed.username !== "" || parsed.password !== "") return URL_RULE;
  if (parsed.hostname === "") return URL_RULE;
  if (parsed.search !== "" || parsed.hash !== "") return URL_RULE;
  return undefined;
}

/** 规范化上游根地址：主机小写、去默认端口、去末尾斜杠（GW-10）。调用前先过 baseUrlProblem。 */
export function normalizeBaseUrl(value: string): string {
  const parsed = new URL(value);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
}

/** 校验真实 UTC 日历日 YYYY-MM-DD（拒 2026-02-30 等非法日历日）。 */
export function isValidUtcDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() + 1 === m && date.getUTCDate() === d;
}
