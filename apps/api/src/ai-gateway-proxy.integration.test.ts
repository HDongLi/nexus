import { execFile } from "node:child_process";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * 出站直连绕过系统代理与 NODE_USE_ENV_PROXY=1 集成验收（GW-39，2026-12-06）。
 * 在独立子进程中开启 NODE_USE_ENV_PROXY=1 且将 HTTP_PROXY/HTTPS_PROXY 指向不可达地址、清空 NO_PROXY：
 * 断言 requestJson 与 openUpstream 对 http 与 https 均直连回 200，同一进程内内置 fetch 对照组走代理被拒。
 */

let tempDir: string;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "nexus-ai-gw-proxy-"));
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
});

describe("出站客户端直连绕过代理环境变量（GW-39）", () => {
  it("NODE_USE_ENV_PROXY=1 + 失效 HTTP_PROXY/HTTPS_PROXY：requestJson 与 openUpstream 的 http/https 全通，fetch 对照失败", async () => {
    const childPath = join(import.meta.dirname, "testing", "ai-gateway-proxy-child.ts");
    const source = await readFile(childPath, "utf8");
    const cert = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(source)?.[0];
    if (cert === undefined) throw new Error("子进程脚本中未找到测试自签证书");

    const caFile = join(tempDir, "ca.pem");
    await writeFile(caFile, `${cert}\n`, "utf8");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      ALL_PROXY: "http://127.0.0.1:9",
      NODE_EXTRA_CA_CERTS: caFile,
    };
    delete env.NO_PROXY;
    delete env.no_proxy;

    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        [childPath],
        { env, timeout: 30_000, killSignal: "SIGKILL" },
        (err, out) => (err === null ? resolve(out) : reject(new Error(`${err.message}\n${out}`))),
      );
    });

    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as {
      switchOn?: string;
      httpJson: { status?: number; json?: { data?: Array<{ id: string }> } };
      httpsJson: { status?: number; json?: { data?: Array<{ id: string }> } };
      httpStream: { status?: number; json?: { data?: Array<{ id: string }> } };
      httpsStream: { status?: number; json?: { data?: Array<{ id: string }> } };
      control: string;
    };

    expect(result.switchOn).toBe("1");
    expect(result.httpJson.status, JSON.stringify(result)).toBe(200);
    expect(result.httpsJson.status, JSON.stringify(result)).toBe(200);
    expect(result.httpStream.status, JSON.stringify(result)).toBe(200);
    expect(result.httpsStream.status, JSON.stringify(result)).toBe(200);
    expect(result.control).toMatch(/^fetch ERR/);
  }, 60_000);
});
