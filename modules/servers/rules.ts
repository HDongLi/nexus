/**
 * 服务器登记的规则（规格 RL-11、RL-12、RL-13；设计 06a「契约」的规则表，2026-11-30）。
 * 全是纯函数：路由声明（zod 的校验）和用例共用这一份，不抄第二遍。
 *
 * 长度都按 Unicode 码点数（规格「术语」的「码点」）：一个四字节字符算一个，不是两个。
 * 上限是模块常量，缺省值见 DEFAULT_LIMITS；用例那一层拿构造参数 tuning 里的上限再判一遍（测试拨表用）。
 * 模块不能 import 应用层，所以入口地址的规则照抄 apps/api/src/config.ts 的 parsePublicOrigin，两份互相指着。
 */

/** 名字去掉首尾空白后的码点数上限（规格 RL-11）。 */
export const NAME_MAX = 64;
/** 头像字的码点数上限（照 P-28）。 */
export const AVATAR_MAX = 2;
/** 备注的码点数上限（设计 06a「配置」；没有实测依据）。 */
export const NOTE_MAX = 2000;
/** 应用根目录的字符数上限（设计 06a「配置」；没有实测依据）。 */
export const APP_ROOT_MAX = 1024;
/** 连接档案里登录名的字符数上限（规格 RL-13）。 */
export const USER_MAX = 64;
/** 主机名的字符数上限（域名全长的老规矩）。 */
export const HOST_MAX = 253;
export const PORT_MIN = 1;
export const PORT_MAX = 65535;

export const NAME_RULE = "名字去掉首尾空白后是 1 到 64 个字符，不能有控制字符";
export const AVATAR_RULE = "头像字最长 2 个字符，中间不能有空白；留空表示不设";
export const NOTE_RULE = "备注最长 2000 个字符，除换行和制表外不能有控制字符";
export const BASE_URL_RULE =
  "入口地址是 http 或 https 的绝对地址，不带路径、查询串、片段、账号和口令；留空表示没有";
export const CONNECTION_USER_RULE =
  "登录名是 1 到 64 个字符，只许字母、数字、下划线、点、连字符，首字符是字母或下划线";
export const CONNECTION_HOST_RULE = "主机是主机名或 IP（IPv6 要带方括号），不带空白、斜杠和 @";
export const CONNECTION_PORT_RULE = "端口是 1 到 65535 的整数";
export const APP_ROOT_RULE =
  "应用根目录是服务器上的绝对路径：以 / 开头，只许字母、数字、点、下划线、连字符、斜杠，不含 ..，最长 1024 个字符；留空表示不设";

export interface Limits {
  nameMax: number;
  avatarMax: number;
  noteMax: number;
  appRootMax: number;
}

export const DEFAULT_LIMITS: Readonly<Limits> = {
  nameMax: NAME_MAX,
  avatarMax: AVATAR_MAX,
  noteMax: NOTE_MAX,
  appRootMax: APP_ROOT_MAX,
};

/** 一个串有多少个码点（规格「术语」的数法）。 */
export const codepoints = (value: string): number => Array.from(value).length;

/** Unicode 的 Cc 类：C0 和 C1 控制字符。 */
const CONTROL = /\p{Cc}/u;
const WHITESPACE = /\s/u;

export const normalizeName = (raw: string): string => raw.trim();

/** 这个名字收不收。收的是原始输入，判的是去掉首尾空白之后的值。 */
export function nameAccepted(raw: string, limits: Limits = DEFAULT_LIMITS): boolean {
  const value = normalizeName(raw);
  const length = codepoints(value);
  return length >= 1 && length <= limits.nameMax && !CONTROL.test(value);
}

export const normalizeAvatar = (raw: string): string => raw.trim();

/** 这个头像字收不收。判的是去掉首尾空白之后的值：里面不许再有空白，也不许有控制字符。 */
export function avatarAccepted(raw: string, limits: Limits = DEFAULT_LIMITS): boolean {
  const value = normalizeAvatar(raw);
  return codepoints(value) <= limits.avatarMax && !WHITESPACE.test(value) && !CONTROL.test(value);
}

/** 这个备注收不收：至多 noteMax 个码点，除换行和制表外不含控制字符。按原样存，不去空白。 */
export function noteAccepted(raw: string, limits: Limits = DEFAULT_LIMITS): boolean {
  if (codepoints(raw) > limits.noteMax) return false;
  for (const char of raw) {
    if (char === "\n" || char === "\t") continue;
    if (CONTROL.test(char)) return false;
  }
  return true;
}

/**
 * 入口地址：空串（或全是空白）是没有，回 ""；合法的回规范形式（小写的主机名、去掉默认端口、
 * 去掉末尾斜杠）；不合法回 undefined。规则同 parsePublicOrigin（规格 RL-12、I-38）。
 */
export function baseUrlOf(raw: string): string | undefined {
  const value = raw.trim();
  if (value === "") return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return undefined;
  return url.origin;
}

export function baseUrlAccepted(raw: string): boolean {
  return baseUrlOf(raw) !== undefined;
}

/**
 * 登录名的式子（写进契约）。收紧成白名单（规格只说不含空白和 @）：它要当 ssh 的参数，
 * 以短横开头的值会被当成选项；拼参数的那一层自己不设防，规则层是唯一防线，所以只放行用得着的字符。
 * 2026-11-30 审查 D-03 之后放开点号（规格 RL-13 勘误）：带点号的登录名很常见。首字符规则不动。
 */
export const CONNECTION_USER_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export function connectionUserAccepted(raw: string): boolean {
  return raw.length >= 1 && raw.length <= USER_MAX && CONNECTION_USER_PATTERN.test(raw);
}

/** 一节主机名：字母数字和连字符，不以连字符开头结尾。IPv4 天然合这个式子。 */
const LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
/** 方括号里的 IPv6：十六进制、冒号，和 IPv4 映射地址里的点。 */
const BRACKETED_IPV6 = /^\[[0-9A-Fa-f:.]+\]$/;

export function connectionHostAccepted(raw: string): boolean {
  if (raw.length < 1 || raw.length > HOST_MAX) return false;
  // 三样在哪种写法下都不许有（规格 RL-13）。
  if (WHITESPACE.test(raw) || raw.includes("/") || raw.includes("@")) return false;
  if (raw.startsWith("[")) return BRACKETED_IPV6.test(raw);
  return raw.split(".").every((label) => LABEL_PATTERN.test(label));
}

/** 端口收不收。形状不对的（字符串、小数）一律不收。 */
export function portAccepted(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= PORT_MIN && value <= PORT_MAX
  );
}

/**
 * 应用根目录：空串是没配，回 ""；合法的去掉末尾斜杠回规范形式；不合法回 undefined。
 * 规格没给规则；收窄成这些字符是因为第二波要把它拼进远端的命令（设计 06a「契约」）。
 */
export function appRootOf(raw: string, limits: Limits = DEFAULT_LIMITS): string | undefined {
  if (raw === "") return "";
  if (raw.length > limits.appRootMax || raw.includes("..")) return undefined;
  if (!/^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)*\/?$/.test(raw)) return undefined;
  return raw.replace(/\/+$/, "") || "/";
}

export function appRootAccepted(raw: string): boolean {
  return appRootOf(raw) !== undefined;
}
