/**
 * 从 `Authorization` 头里取访问令牌的原文（设计 07「Git 闸怎么做」第 1 步，规格 GA-05，2026-12-02）。纯函数。
 *
 * 两种写法都认：
 * - `Basic <Base64>`：解开之后**按第一个冒号切**，冒号之后整段是原文；用户名空着、乱填、填账号名都一样（规格 GA-05）。
 * - `Bearer <原文>`：方案后面去掉首尾空白的那一段。
 * 别的方案、Base64 解不开、原文是空串，都回 undefined，当没带凭据（Git 闸回 401）。
 * 只认这一个头：cookie、会话凭据在 Git 端点上都不是凭据（规格 GA-06），那是不读，不是在这里判。
 */
export function secretFromAuthorization(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const [scheme = "", ...rest] = header.trim().split(/\s+/);
  const value = rest.join(" ").trim();
  if (scheme === "" || value === "") return undefined;
  if (/^bearer$/i.test(scheme)) return value;
  if (!/^basic$/i.test(scheme)) return undefined;
  // Base64 解不开（不是字母表里的字符、长度不是 4 的倍数）就当没带：Node 的解码很宽松，不替我们判。
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return undefined;
  const decoded = Buffer.from(value, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  const secret = colon < 0 ? "" : decoded.slice(colon + 1);
  return secret === "" ? undefined : secret;
}
