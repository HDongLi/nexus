import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROBE_PRELUDE, SCRIPTS } from "@nexus/deploy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * 真脚本对着真服务跑（2026-11-30 真机实弹后加）：探健康的两支脚本（健康检查、状态探测）和它们共用的探测函数，
 * 对着一个本地 HTTP 服务真跑一遍——正文在前、状态码在最后一行，三级回退（curl、wget、bash 的 /dev/tcp）各跑一遍；
 * 整支健康检查脚本对着回 200 的服务几秒内退出 0。
 *
 * 假服务器不走这段脚本（健康那一步是演的），脚本里的错谁都看不见：原先读的人取第一行当状态码，而 curl 把状态码
 * 接在正文后面写，健康接口一有正文就 58 秒内永远判不成，真机上的发布全败在健康检查这一步，本机和持续集成都是绿的。
 *
 * 起真进程，不碰库。机器上没有 bash（Windows 上只有 Git 自带的那个算数）、或没有哪一级工具的，那一条用例跳过。
 * 强制走某一级的办法是把 PATH 换成一个只放那几样工具的目录（符号链接）：Windows 的开发机上不稳，这三组只在 Linux 上跑。
 */

const HEALTH_BODY = '{"version":"1.0.0"}\n';

interface Ran {
  code: number;
  stdout: string;
}

/** bash 的绝对路径：换 PATH 的那几条用例要它自己不受 PATH 影响（Windows 上转成 Windows 路径）。 */
const BASH_BIN = (() => {
  try {
    return execFileSync(
      "sh",
      [
        "-c",
        'p="$(command -v bash)"; if command -v cygpath >/dev/null 2>&1; then cygpath -w "$p"; else printf "%s" "$p"; fi',
      ],
      { encoding: "utf8", windowsHide: true },
    ).trim();
  } catch {
    return "bash";
  }
})();

function run(script: string, args: readonly string[], path: string | undefined): Promise<Ran> {
  return new Promise((resolve, reject) => {
    execFile(
      BASH_BIN,
      ["-c", script, "nexus-probe", ...args],
      {
        encoding: "utf8",
        // 修不好的话健康检查要挂满 58 秒才退出：这里 20 秒就判失败，用例不用等它。
        timeout: 20_000,
        windowsHide: true,
        env: path === undefined ? process.env : { ...process.env, PATH: path },
      },
      (error, stdout) => {
        // 起不来、超时（code 不是数字）都算这一条没跑成；远端的退出码原样带回。
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({ code: error ? (error.code as number) : 0, stdout });
      },
    );
  });
}

function where(tool: string): string | undefined {
  try {
    return execFileSync("sh", ["-c", `command -v ${tool}`], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
  } catch {
    return undefined;
  }
}

let room: string | undefined;
/** 一个只放了这几样工具的目录，当 PATH 用；哪一样没有就回 undefined（那一条用例跳过）。 */
async function only(tools: readonly string[]): Promise<string | undefined> {
  room ??= await mkdtemp(join(tmpdir(), "nexus-probe-path-"));
  const found = tools.map((tool) => [tool, where(tool)] as const);
  if (found.some(([, at]) => at === undefined)) return undefined;
  try {
    for (const [tool, at] of found) await symlink(at ?? "", join(room ?? "", tool));
  } catch {
    return undefined;
  }
  return room;
}

/** 有没有能用的 bash：Windows 上系统那个 bash 是没装 WSL 时的占位（装了也是另一个系统），只认 Git 自带的。 */
async function usableShell(): Promise<boolean> {
  try {
    const name = execFileSync("bash", ["-c", "uname -s"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    }).trim();
    return process.platform !== "win32" || /MSYS|MINGW/u.test(name);
  } catch {
    return false;
  }
}

const shell = await usableShell();
// 强制走某一级回退要靠符号链接拼一个 PATH：Windows 的开发机上不稳，这三组只在 Linux 上跑（持续集成会跑到）。
const forceable = shell && process.platform !== "win32";
const CURL = forceable ? await only(["curl", "sed"]) : undefined;
const WGET = forceable ? await only(["wget", "sed", "tail"]) : undefined;
const BASH = forceable ? await only(["bash", "sed"]) : undefined;

let server: Server;
let port = 0;
let closedPort = 0;

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/health.json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(HEALTH_BODY);
      return;
    }
    if (request.url === "/broken") {
      response.writeHead(500);
      response.end("boom\n");
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  // 没人应答的端口：先听着再关掉，这个端口号此刻没有人用。
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  closedPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (room !== undefined) await rm(room, { recursive: true, force: true });
});

const probeScript = `${PROBE_PRELUDE}\nnexus_probe "$1" "$2"`;
const lines = (out: string): string[] => out.replace(/\n$/u, "").split("\n");
const lastLine = (out: string): string => lines(out).at(-1) ?? "";
const firstLine = (out: string): string => lines(out)[0] ?? "";

describe.skipIf(!shell)("探测函数 nexus_probe：正文在前、状态码在最后一行", () => {
  describe.skipIf(CURL === undefined)("有 curl", () => {
    it("200，正文是一行 JSON、文件末尾带换行（静态文件的样子）", async () => {
      const ran = await run(probeScript, [String(port), "/health.json"], CURL);
      expect(ran.code).toBe(0);
      expect(lastLine(ran.stdout)).toBe("200");
      expect(firstLine(ran.stdout)).toBe('{"version":"1.0.0"}');
    });
    it("500", async () => {
      const ran = await run(probeScript, [String(port), "/broken"], CURL);
      expect(lastLine(ran.stdout)).toBe("500");
    });
    it("没人应答是 000", async () => {
      const ran = await run(probeScript, [String(closedPort), "/health.json"], CURL);
      expect(lastLine(ran.stdout)).toBe("000");
    });
  });

  describe.skipIf(WGET === undefined)("没有 curl、有 wget", () => {
    it("200，正文在前", async () => {
      const ran = await run(probeScript, [String(port), "/health.json"], WGET);
      expect(ran.code).toBe(0);
      expect(lastLine(ran.stdout)).toBe("200");
      expect(firstLine(ran.stdout)).toBe('{"version":"1.0.0"}');
    });
    it("500", async () => {
      const ran = await run(probeScript, [String(port), "/broken"], WGET);
      expect(lastLine(ran.stdout)).toBe("500");
    });
    it("没人应答是 000", async () => {
      const ran = await run(probeScript, [String(closedPort), "/health.json"], WGET);
      expect(lastLine(ran.stdout)).toBe("000");
    });
  });

  describe.skipIf(BASH === undefined)("只有 bash（/dev/tcp）", () => {
    it("200，正文在前", async () => {
      const ran = await run(probeScript, [String(port), "/health.json"], BASH);
      expect(ran.code).toBe(0);
      expect(lastLine(ran.stdout)).toBe("200");
      expect(firstLine(ran.stdout)).toBe('{"version":"1.0.0"}');
    });
    it("500", async () => {
      const ran = await run(probeScript, [String(port), "/broken"], BASH);
      expect(lastLine(ran.stdout)).toBe("500");
    });
    it("没人应答是 000", async () => {
      const ran = await run(probeScript, [String(closedPort), "/health.json"], BASH);
      expect(lastLine(ran.stdout)).toBe("000");
    });
  });
});

describe.skipIf(!shell)("整支脚本", () => {
  it("健康检查：对着回 200 的服务几秒内退出 0，带回第几秒和自报的版本", async () => {
    const started = Date.now();
    const ran = await run(SCRIPTS.health, [String(port), "/health.json"], undefined);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(ran.code).toBe(0);
    expect(ran.stdout.trim()).toMatch(/^[0-9]+\t1\.0\.0$/u);
  });

  it("状态探测：一行五格，状态码和版本对得上（活性、自启问不出来是空格）", async () => {
    const ran = await run(
      SCRIPTS.status,
      ["nexus-app-x.service", String(port), "/health.json"],
      undefined,
    );
    expect(ran.code).toBe(0);
    const fields = ran.stdout.trim().split("\t");
    expect(fields).toHaveLength(5);
    expect(fields[0]).toBe("0");
    expect(fields[3]).toBe("200");
    expect(fields[4]).toBe("1.0.0");
  });
});
