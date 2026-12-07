import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * 零第三方 SDK 的 COS XML Auth v5 纯函数签名器与最小 XML 编解码（规格 DR-08、DR-12；设计 P6 §2.5）。
 * 凭据仅作函数入参瞬时计算 HMAC-SHA1，不写日志、不进异常消息。
 */

export interface CosSignInput {
  method: string;
  pathname: string;
  query?: Record<string, string> | undefined;
  headers: Record<string, string>;
  secretId: string;
  secretKey: string;
  now?: Date | undefined;
  expiresSeconds?: number | undefined;
  keyTime?: string | undefined;
}

export interface CosSignResult {
  authorization: string;
  keyTime: string;
  headerList: string;
  urlParamList: string;
  signature: string;
}

export interface MultipartCompletedPart {
  partNumber: number;
  etag: string;
}

/** RFC 3986 百分号编码（额外转义 ! ' ( ) *）。 */
export function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function sha1Hex(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex");
}

function hmacSha1Hex(key: string, data: string): string {
  return createHmac("sha1", key).update(data, "utf8").digest("hex");
}

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalizeEntries(
  record: Record<string, string> | undefined,
  trimValues: boolean,
): { list: string; encoded: string } {
  if (record === undefined) return { list: "", encoded: "" };
  const entries = Object.entries(record)
    .map(([key, value]): [string, string] => [
      rfc3986Encode(key.toLowerCase()),
      rfc3986Encode(trimValues ? value.trim() : value),
    ])
    .sort(([a], [b]) => asciiCompare(a, b));
  return {
    list: entries.map(([key]) => key).join(";"),
    encoded: entries.map(([key, value]) => `${key}=${value}`).join("&"),
  };
}

export function signCosRequest(input: CosSignInput): CosSignResult {
  const startSec = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const expires = input.expiresSeconds ?? 900;
  const keyTime = input.keyTime ?? `${String(startSec)};${String(startSec + expires)}`;

  const canonicalPath = input.pathname.startsWith("/") ? input.pathname : `/${input.pathname}`;
  const params = canonicalizeEntries(input.query, false);
  const headers = canonicalizeEntries(input.headers, true);

  const httpString = `${input.method.toLowerCase()}\n${canonicalPath}\n${params.encoded}\n${headers.encoded}\n`;
  const stringToSign = `sha1\n${keyTime}\n${sha1Hex(httpString)}\n`;
  const signKey = hmacSha1Hex(input.secretKey, keyTime);
  const signature = hmacSha1Hex(signKey, stringToSign);

  const authorization = [
    "q-sign-algorithm=sha1",
    `q-ak=${input.secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headers.list}`,
    `q-url-param-list=${params.list}`,
    `q-signature=${signature}`,
  ].join("&");

  return {
    authorization,
    keyTime,
    headerList: headers.list,
    urlParamList: params.list,
    signature,
  };
}

/** 供本地假 COS 服务端校验真实 COS Auth v5 签名头，保证假件与真件同一契约。 */
export function verifyCosAuthorization(input: {
  authorization: string | undefined;
  method: string;
  pathname: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  secretId: string;
  secretKey: string;
}): boolean {
  if (input.authorization === undefined || input.authorization === "") return false;
  const parsed = new Map<string, string>();
  for (const part of input.authorization.split("&")) {
    const idx = part.indexOf("=");
    if (idx <= 0) return false;
    parsed.set(part.slice(0, idx), part.slice(idx + 1));
  }
  if (parsed.get("q-sign-algorithm") !== "sha1") return false;
  if (parsed.get("q-ak") !== input.secretId) return false;
  const keyTime = parsed.get("q-key-time");
  const sig = parsed.get("q-signature");
  const headerList = parsed.get("q-header-list") ?? "";
  const urlParamList = parsed.get("q-url-param-list") ?? "";
  if (keyTime === undefined || sig === undefined) return false;

  const signedHeaders: Record<string, string> = {};
  if (headerList !== "") {
    for (const encodedKey of headerList.split(";")) {
      const rawKey = decodeURIComponent(encodedKey);
      const rawVal = input.headers[rawKey];
      if (rawVal === undefined) return false;
      signedHeaders[rawKey] = Array.isArray(rawVal) ? rawVal.join(",") : rawVal;
    }
  }
  const signedQuery: Record<string, string> = {};
  if (urlParamList !== "") {
    const lowerQuery = new Map<string, string>();
    for (const [k, v] of Object.entries(input.query)) {
      lowerQuery.set(rfc3986Encode(k.toLowerCase()), v);
    }
    for (const encodedKey of urlParamList.split(";")) {
      const val = lowerQuery.get(encodedKey);
      if (val === undefined) return false;
      signedQuery[decodeURIComponent(encodedKey)] = val;
    }
  }

  const expected = signCosRequest({
    method: input.method,
    pathname: input.pathname,
    query: signedQuery,
    headers: signedHeaders,
    secretId: input.secretId,
    secretKey: input.secretKey,
    keyTime,
  });
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected.signature, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function unescapeXml(text: string): string {
  return text
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

export function buildCompleteMultipartXml(parts: readonly MultipartCompletedPart[]): string {
  const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const body = ordered
    .map(
      (part) =>
        `<Part><PartNumber>${String(part.partNumber)}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`,
    )
    .join("");
  return `<CompleteMultipartUpload>${body}</CompleteMultipartUpload>`;
}

export function extractXmlTag(xml: string, tagName: string): string | undefined {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<${escaped}>([\\s\\S]*?)</${escaped}>`).exec(xml);
  const value = match?.[1];
  return value === undefined ? undefined : unescapeXml(value.trim());
}
