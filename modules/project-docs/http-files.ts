/**
 * 回文件时两个头的拼法（规格 PD-33，设计 10「下载」，2026-12-03 T-0091）。纯函数。
 * `Content-Disposition` 里只放相对路径的最后一段：盘上的位置从这里到不了客户端（规格 PD-04）。
 */

/** RFC 5987 的百分号编码：attr-char 之外的都编掉。encodeURIComponent 留着没编的 `! ' ( ) *` 里，后四个不属于 attr-char。 */
function encodeExtended(name: string): string {
  return encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * ASCII 的兜底文件名（RFC 6266 的 quoted-string）：不是可见 ASCII 的字符丢掉，引号和反斜杠换成下划线
 * （quoted-string 里它们要转义，换掉更稳）。中文名只剩扩展名（`报.pdf` 兜底成 `.pdf`）；一个字符都不剩就是 download。
 */
export function asciiFallbackName(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/g, "").replace(/["\\]/g, "_");
  return fallback === "" ? "download" : fallback;
}

/**
 * `attachment; filename="<ASCII 兜底>"; filename*=UTF-8''<百分号编码>`（RFC 6266 的 disposition，filename* 照 RFC 5987）。
 * 浏览器认得 filename* 就用它，中文名留得住；老工具只认 filename。
 */
export function contentDisposition(name: string): string {
  return `attachment; filename="${asciiFallbackName(name)}"; filename*=UTF-8''${encodeExtended(name)}`;
}

/** Content-Length 头的值：没给、不是整数、是负数都回 undefined（调用方按「没带长度」处理）。 */
export function declaredLength(header: string | undefined): number | undefined {
  if (header === undefined || !/^\d+$/.test(header.trim())) return undefined;
  const value = Number(header);
  return Number.isSafeInteger(value) ? value : undefined;
}
