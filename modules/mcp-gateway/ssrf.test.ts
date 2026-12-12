import type dns from "node:dns";
import { describe, expect, it } from "vitest";
import {
  createSsrfSafeLookup,
  isBlockedSsrfIp,
  validateUpstreamUrl,
  type DnsLookupAllFn,
} from "./ssrf.ts";

describe("modules/mcp-gateway 双阶段 SSRF 防护测试（设计 §3.3）", () => {
  it("永久硬拦截云元数据 169.254.169.254、::ffff:169.254.169.254、十进制/十六进制变形与危险元数据主机名（即使 allowLoopback=true）", () => {
    const alwaysBlockedUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "http://169.254.0.1/mcp",
      "http://[::ffff:169.254.169.254]/mcp",
      "http://[0:0:0:0:0:ffff:a9fe:a9fe]/mcp",
      "http://2852039166/mcp",
      "http://0xa9fea9fe/mcp",
      "http://0.0.0.0:8080/mcp",
      "http://[::]/mcp",
      "http://[fe80::1]/mcp",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://sub.metadata.google.internal/mcp",
      "http://instance-data/latest/meta-data/",
      "http://metadata/mcp",
      "ftp://mcp.example.org/rpc",
      "http://user:secret@mcp.example.org/rpc",
      "https://mcp.example.org/rpc#fragment",
    ];

    for (const url of alwaysBlockedUrls) {
      expect(validateUpstreamUrl(url, { allowLoopback: false }).kind, `prod: ${url}`).toBe(
        "ssrf_blocked",
      );
      expect(validateUpstreamUrl(url, { allowLoopback: true }).kind, `loopback: ${url}`).toBe(
        "ssrf_blocked",
      );
    }
  });

  it("RFC 1918 私网段、CGNAT（100.64.0.0/10）与 IPv6 ULA（fc00::/7）在两种模式下均 100% 拦截", () => {
    const privateUrls = [
      "http://10.0.0.12/mcp",
      "http://172.16.0.1/mcp",
      "http://172.31.255.254/mcp",
      "http://192.168.1.100/mcp",
      "http://100.64.0.1/mcp",
      "http://100.100.100.200/latest/meta-data/",
      "http://[fd12:3456:789a::1]:8080/mcp",
      "http://[::ffff:10.0.0.1]/mcp",
    ];

    for (const url of privateUrls) {
      expect(validateUpstreamUrl(url, { allowLoopback: false }).kind, `prod: ${url}`).toBe(
        "ssrf_blocked",
      );
      expect(validateUpstreamUrl(url, { allowLoopback: true }).kind, `loopback: ${url}`).toBe(
        "ssrf_blocked",
      );
    }
    // 172.32.x.x 不属 172.16.0.0/12 私网段
    expect(isBlockedSsrfIp("172.32.0.1", { allowLoopback: false })).toBe(false);
  });

  it("allowLoopback 开关：默认阻断 127.0.0.1 / ::1 / localhost，显式开启时仅放行本机回环且继续拦 *.localhost", () => {
    const loopbackUrls = [
      "http://127.0.0.1:18900/mcp",
      "http://127.0.1.2:9000/mcp",
      "http://[::1]:18900/mcp",
      "http://localhost:18900/mcp",
    ];

    for (const url of loopbackUrls) {
      expect(validateUpstreamUrl(url, { allowLoopback: false }).kind, `default: ${url}`).toBe(
        "ssrf_blocked",
      );
      expect(validateUpstreamUrl(url, { allowLoopback: true }).kind, `allowed: ${url}`).toBe("ok");
    }

    expect(
      validateUpstreamUrl("http://evil.localhost:8080/mcp", { allowLoopback: true }).kind,
    ).toBe("ssrf_blocked");
    expect(validateUpstreamUrl("https://mcp.example.org/v1/rpc", { allowLoopback: false })).toEqual(
      {
        kind: "ok",
        url: "https://mcp.example.org/v1/rpc",
        hostname: "mcp.example.org",
      },
    );
    expect(
      validateUpstreamUrl("https://mcp.example.org/rpc?key=sk-ant-api03-FAKE00000000000000000000", {
        allowLoopback: false,
      }).kind,
    ).toBe("invalid");
  });

  it("阶段 2 DNS lookup 防重绑定：域名解析命中 169.254.169.254 或私网 IP 时在建连前直接阻断（含 all=true 与 all=false）", async () => {
    const rebindToMetadata: DnsLookupAllFn = (_host, _opts, cb) => {
      cb(null, [{ address: "169.254.169.254", family: 4 }]);
    };
    const lookupMeta = createSsrfSafeLookup({ allowLoopback: true }, rebindToMetadata);

    const singleErr = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      lookupMeta("rebind.example.org", { family: 4 }, (err) => resolve(err));
    });
    expect(singleErr?.code).toBe("ESSRFBLOCKED");

    const allErr = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      lookupMeta("rebind.example.org", { all: true }, (err) => resolve(err));
    });
    expect(allErr?.code).toBe("ESSRFBLOCKED");

    const publicDns: DnsLookupAllFn = (_host, _opts, cb) => {
      cb(null, [{ address: "93.184.216.34", family: 4 }]);
    };
    const lookupPublic = createSsrfSafeLookup({ allowLoopback: false }, publicDns);

    const singleOk = await new Promise<{ err: NodeJS.ErrnoException | null; addr: string }>(
      (resolve) => {
        lookupPublic("mcp.example.org", {}, (err, addr) =>
          resolve({ err, addr: typeof addr === "string" ? addr : "" }),
        );
      },
    );
    expect(singleOk).toEqual({ err: null, addr: "93.184.216.34" });

    const allOk = await new Promise<{
      err: NodeJS.ErrnoException | null;
      addrs: dns.LookupAddress[];
    }>((resolve) => {
      lookupPublic("mcp.example.org", { all: true }, (err, addrs) =>
        resolve({ err, addrs: Array.isArray(addrs) ? addrs : [] }),
      );
    });
    expect(allOk).toEqual({
      err: null,
      addrs: [{ address: "93.184.216.34", family: 4 }],
    });
  });
});
