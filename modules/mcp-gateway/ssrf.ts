import dns from "node:dns";
import { builtinCredentialInspection } from "./credential-rules.ts";

/**
 * 双阶段 SSRF 防护（2026-12-11 T-0127，设计 §3.3）：
 * - 阶段 1（validateUpstreamUrl）：URL 注册/修改期静态校验（http/https、无账密/片段/空白、永拦云元数据
 *   169.254.0.0/16 与 ::ffff:169.254.169.254 [含 WHATWG URL 归一化的 ::ffff:a9fe:a9fe]、链路本地与私网段）；
 * - 阶段 2（createSsrfSafeLookup）：出站 TCP 建连前复核 DNS 解析出的全部 IP，阻断 DNS 重绑定攻击；
 * - allowLoopback 测试开关**仅放行** 127.0.0.0/8、::1、localhost，其余云元数据与私网段继续 100% 硬拦截。
 */

export const UPSTREAM_URL_MAX_LENGTH = 2048;

const BLOCKED_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata", "instance-data"]);

export interface SsrfCheckOptions {
  readonly allowLoopback?: boolean | undefined;
}

export type UpstreamUrlValidation =
  | { readonly kind: "ok"; readonly url: string; readonly hostname: string }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "ssrf_blocked"; readonly reason: string };

export type DnsLookupAllFn = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

/** 解析标准点分十进制 IPv4 为无符号 32 位整数；不合法返回 undefined。 */
export function parseIpv4(ip: string): number | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let acc = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return undefined;
    acc = ((acc << 8) | octet) >>> 0;
  }
  return acc;
}

/** 解析 IPv6（含 `::` 压缩、末尾点分 IPv4 映射及纯十六进制 `::ffff:a9fe:a9fe`）为 8 个 16 位字。 */
export function parseIpv6Words(rawIp: string): Uint16Array | undefined {
  const ip =
    rawIp.startsWith("[") && rawIp.endsWith("]")
      ? rawIp.slice(1, -1).toLowerCase()
      : rawIp.toLowerCase();
  if (ip === "" || ip.includes("%")) return undefined;

  let working = ip;
  const lastColon = working.lastIndexOf(":");
  if (lastColon >= 0 && working.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(working.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleParts = working.split("::");
  if (doubleParts.length > 2) return undefined;
  const parseGroupList = (segment: string): number[] | undefined => {
    if (segment === "") return [];
    const tokens = segment.split(":");
    const nums: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return undefined;
      nums.push(Number.parseInt(tok, 16));
    }
    return nums;
  };

  const left = parseGroupList(doubleParts[0] ?? "");
  if (left === undefined) return undefined;
  if (doubleParts.length === 1) {
    if (left.length !== 8) return undefined;
    return Uint16Array.from(left);
  }
  const right = parseGroupList(doubleParts[1] ?? "");
  if (right === undefined) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  const zeros = Array.from({ length: missing }, () => 0);
  return Uint16Array.from([...left, ...zeros, ...right]);
}

function isBlockedIpv4Uint(ip4: number, allowLoopback: boolean): boolean {
  // 永远硬拦截：0.0.0.0/8、169.254.0.0/16（云元数据 169.254.169.254）、224.0.0.0/4（组播）、240.0.0.0/4（保留/广播）
  if (ip4 >>> 24 === 0) return true;
  if (ip4 >>> 16 === 0xa9fe) return true;
  if (ip4 >>> 28 === 0xe || ip4 >>> 28 === 0xf) return true;
  // 回环段 127.0.0.0/8：仅在 allowLoopback 显式开启时放行
  if (ip4 >>> 24 === 127) return !allowLoopback;
  // 私网与运营商级 NAT 段（即使 allowLoopback=true 亦继续 100% 拦截，设计 §3.3）：
  // 10.0.0.0/8、172.16.0.0/12、192.168.0.0/16、100.64.0.0/10（含 100.100.100.200）、198.18.0.0/15
  if (ip4 >>> 24 === 10) return true;
  if (ip4 >>> 20 === 0xac1) return true;
  if (ip4 >>> 16 === 0xc0a8) return true;
  if ((ip4 & 0xffc00000) >>> 0 === 0x64400000) return true;
  if ((ip4 & 0xfffe0000) >>> 0 === 0xc6120000) return true;
  return false;
}

/** 判定单个 IPv4 / IPv6 字面量是否命中 SSRF 受限网段（自动解包 ::ffff:<ipv4> 与 NAT64）。 */
export function isBlockedSsrfIp(rawIp: string, options: SsrfCheckOptions = {}): boolean {
  const allowLoopback = options.allowLoopback === true;
  const trimmed = rawIp.trim();
  if (trimmed.includes("%")) return true;

  const v4 = parseIpv4(trimmed);
  if (v4 !== undefined) {
    return isBlockedIpv4Uint(v4, allowLoopback);
  }

  const w = parseIpv6Words(trimmed);
  if (w === undefined) return true;

  const prefixZeros6 =
    w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0;
  // 未指定地址 ::
  if (prefixZeros6 && w[6] === 0 && w[7] === 0) return true;
  // IPv6 回环 ::1
  if (prefixZeros6 && w[6] === 0 && w[7] === 1) return !allowLoopback;
  // IPv4 映射地址 ::ffff:0:0/96 或 IPv4 兼容地址 ::/96 或 NAT64 64:ff9b::/96
  const isV4Mapped =
    w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0xffff;
  const isNat64 =
    w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0;
  if (isV4Mapped || prefixZeros6 || isNat64) {
    const embeddedV4 = (((w[6] ?? 0) << 16) | (w[7] ?? 0)) >>> 0;
    return isBlockedIpv4Uint(embeddedV4, allowLoopback);
  }
  const w0 = w[0] ?? 0;
  // fe80::/10 链路本地、fc00::/7 唯一本地私网、ff00::/8 组播
  if ((w0 & 0xffc0) === 0xfe80) return true;
  if ((w0 & 0xfe00) === 0xfc00) return true;
  if ((w0 & 0xff00) === 0xff00) return true;
  return false;
}

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 阶段 1：注册与修改远端 MCP 服务时的静态 URL 安全校验。 */
export function validateUpstreamUrl(
  rawUrl: string,
  options: SsrfCheckOptions = {},
): UpstreamUrlValidation {
  const allowLoopback = options.allowLoopback === true;
  const trimmed = rawUrl.trim();
  if (trimmed === "" || trimmed.length > UPSTREAM_URL_MAX_LENGTH) {
    return {
      kind: "invalid",
      reason: `上游 URL 长度须在 1 到 ${String(UPSTREAM_URL_MAX_LENGTH)} 个字符之间`,
    };
  }
  if (hasWhitespaceOrControl(trimmed)) {
    return { kind: "invalid", reason: "上游 URL 不得包含空白或控制字符" };
  }
  if (builtinCredentialInspection(trimmed, "in", "").hits.length > 0) {
    return { kind: "invalid", reason: "上游 URL 不得内嵌敏感凭据，请改用代持认证头密钥" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { kind: "invalid", reason: "上游 URL 格式不合法" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { kind: "ssrf_blocked", reason: "上游 URL 协议仅允许 http 或 https" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { kind: "ssrf_blocked", reason: "上游 URL 禁止携带用户信息（username/password）" };
  }
  if (parsed.hash !== "") {
    return { kind: "ssrf_blocked", reason: "上游 URL 禁止携带 #fragment 片段" };
  }

  const rawHost = parsed.hostname;
  const unbracketed =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const hostClean = unbracketed.toLowerCase().replace(/\.+$/, "");
  if (hostClean === "") {
    return { kind: "invalid", reason: "上游 URL 缺少主机名" };
  }
  if (BLOCKED_METADATA_HOSTS.has(hostClean) || hostClean.endsWith(".metadata.google.internal")) {
    return { kind: "ssrf_blocked", reason: "禁止连接云实例元数据主机" };
  }
  if (hostClean === "localhost" || hostClean.endsWith(".localhost")) {
    if (allowLoopback && hostClean === "localhost") {
      return { kind: "ok", url: parsed.toString(), hostname: hostClean };
    }
    return { kind: "ssrf_blocked", reason: "禁止连接本机回环主机（localhost）" };
  }
  if (parseIpv4(hostClean) !== undefined || rawHost.startsWith("[") || hostClean.includes(":")) {
    if (isBlockedSsrfIp(hostClean, { allowLoopback })) {
      return { kind: "ssrf_blocked", reason: "上游 IP 地址命中受限内网、回环或云元数据网段" };
    }
  }
  return { kind: "ok", url: parsed.toString(), hostname: hostClean };
}

/** 阶段 2：构造挂载于 node:http/https 请求的自定义 DNS lookup 钩子，建连前复核解析出的全部 IP。 */
export function createSsrfSafeLookup(
  options: SsrfCheckOptions = {},
  dnsLookup: DnsLookupAllFn = (host, opts, cb) => dns.lookup(host, opts, cb),
): NonNullable<httpLookupFn> {
  return (hostname, rawOpts, callback) => {
    const optsObj: dns.LookupOptions =
      typeof rawOpts === "number" ? { family: rawOpts } : { ...rawOpts };
    const wantsAll = optsObj.all === true;
    const cbAll = callback as unknown as (
      e: NodeJS.ErrnoException | null,
      addrs: dns.LookupAddress[],
    ) => void;
    const failLookup = (failure: NodeJS.ErrnoException): void => {
      if (wantsAll) cbAll(failure, []);
      else callback(failure, "", 4);
    };
    const cleanHost = hostname.toLowerCase().replace(/\.+$/, "");
    if (
      BLOCKED_METADATA_HOSTS.has(cleanHost) ||
      cleanHost.endsWith(".metadata.google.internal") ||
      (cleanHost.endsWith(".localhost") && cleanHost !== "localhost") ||
      (cleanHost === "localhost" && options.allowLoopback !== true)
    ) {
      failLookup(
        Object.assign(new Error("SSRF 防护拦截：目标主机名受限"), { code: "ESSRFBLOCKED" }),
      );
      return;
    }
    dnsLookup(
      hostname,
      {
        family: optsObj.family,
        hints: optsObj.hints,
        verbatim: optsObj.verbatim ?? true,
        all: true,
      },
      (err, addresses) => {
        if (err !== null) {
          failLookup(err);
          return;
        }
        if (!Array.isArray(addresses) || addresses.length === 0) {
          failLookup(Object.assign(new Error("上游域名未解析到可用地址"), { code: "ENOTFOUND" }));
          return;
        }
        for (const entry of addresses) {
          if (isBlockedSsrfIp(entry.address, options)) {
            failLookup(
              Object.assign(new Error("SSRF 防护拦截：上游域名解析命中受限 IP 地址"), {
                code: "ESSRFBLOCKED",
              }),
            );
            return;
          }
        }
        if (wantsAll) {
          cbAll(null, addresses);
        } else {
          const first = addresses[0]!;
          callback(null, first.address, first.family);
        }
      },
    );
  };
}

type httpLookupFn = (
  hostname: string,
  options: dns.LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | dns.LookupAddress[],
    family?: number,
  ) => void,
) => void;
