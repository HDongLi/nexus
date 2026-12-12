import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { probeLoopbackPort } from "./ports.ts";
import { buildPreviewEnv, createDefaultPreviewLauncher, redactLogText } from "./process.ts";

async function pickFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForFileContent(filePath: string, timeoutMs = 5_000): Promise<string> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const content = await readFile(filePath, "utf8").catch(() => "");
    if (content.trim() !== "") return content.trim();
    if (performance.now() > deadline) throw new Error(`等不到文件写入：${filePath}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe("预览进程环境变量白名单与日志路径脱敏（PR-04、PR-10）", () => {
  it("buildPreviewEnv 仅透传最小 OS 白名单与 5 项预览变量，绝不泄露平台密钥", () => {
    const env = buildPreviewEnv({
      port: 19120,
      slug: "demo",
      dataRoot: "/srv/previews/proj-1/data",
      platformEnv: {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        DATABASE_URL: "postgres://secret-db",
        OIDC_CLIENT_SECRET: "top-secret-oidc",
        INSPECTION_MODEL_CREDENTIAL: "top-secret-model",
        NEXUS_SECRET_TEST: "must-not-leak",
      },
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/runner");
    expect(env.NODE_ENV).toBe("development");
    expect(env.PORT).toBe("19120");
    expect(env.HOST).toBe("127.0.0.1");
    expect(env.NEXUS_PREVIEW_PORT).toBe("19120");
    expect(env.NEXUS_PREVIEW_BASE_PATH).toBe("/preview/demo");
    expect(env.NEXUS_DATA_ROOT).toBe("/srv/previews/proj-1/data");

    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.OIDC_CLIENT_SECRET).toBeUndefined();
    expect(env.INSPECTION_MODEL_CREDENTIAL).toBeUndefined();
    expect(env.NEXUS_SECRET_TEST).toBeUndefined();
  });

  it("redactLogText 对平台配置根路径及其斜杠/转义形态全部脱敏替换", () => {
    const text = [
      "boot at /srv/sentinel-data/previews/p1/runs/r1",
      "repo /srv/sentinel-projects/p1.git",
      "dir /srv/sentinel-data/other",
    ].join("\n");
    const redacted = redactLogText(text, [
      "/srv/sentinel-data/previews",
      "/srv/sentinel-projects",
      "/srv/sentinel-data",
    ]);
    expect(redacted).not.toContain("/srv/sentinel-data");
    expect(redacted).not.toContain("/srv/sentinel-projects");
    expect(redacted).toContain("<redacted-path>/p1/runs/r1");
    expect(redacted).toContain("<redacted-path>/p1.git");
  });

  it("拒退子进程（含非 exec 外层 shell fork 形态）在紧缩宽限后升格 SIGKILL 整组终止（PR-10/16，2026-12-12）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nexus-preview-proc-test-"));
    try {
      const launcher = createDefaultPreviewLauncher();
      const pidFile = join(dir, "inner.pid");
      const script = [
        'const fs = require("node:fs");',
        'process.on("SIGTERM", () => {});',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "setInterval(() => {}, 60000);",
      ].join(" ");
      // 用 `cd . &&` 强制外层 sh fork 子进程（复刻 Ubuntu Linux dash -c 不隐式 exec 的行为）。
      const cmd = `cd . && ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
      const proc = await launcher({
        projectId: "p-stubborn",
        slug: "stubborn",
        command: cmd,
        cwd: dir,
        env: buildPreviewEnv({ port: 19199, slug: "stubborn", dataRoot: dir }),
        logPath: join(dir, "preview.log"),
      });

      const innerPid = Number(await waitForFileContent(pidFile));

      // 先以 5s 宽限发起普通 stop（外层 sh 会先死），随后以 80ms 紧缩宽限触发整组 SIGKILL。
      const slowStop = proc.stop(5_000);
      const startedAt = performance.now();
      await proc.stop(80, 1_500);
      await slowStop;
      const elapsed = performance.now() - startedAt;

      expect(elapsed).toBeLessThan(1_500);
      expect(() => process.kill(innerPid, 0)).toThrow();
      if (proc.pid !== undefined) {
        expect(() => process.kill(proc.pid!, 0)).toThrow();
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("外层 shell 先于监听子进程退出时，stop 必等子进程关停释口后才兑现（2026-12-12 Linux CI #131）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nexus-preview-dash-race-"));
    try {
      const port = await pickFreeLoopbackPort();
      const readyFile = join(dir, "ready.pid");
      const script = [
        'const http = require("node:http");',
        'const fs = require("node:fs");',
        "const srv = http.createServer((_req, res) => res.end('ok'));",
        'process.on("SIGTERM", () => setTimeout(() => srv.close(() => process.exit(0)), 180));',
        `srv.listen(${String(port)}, "127.0.0.1", () => fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid)));`,
      ].join(" ");
      const cmd = `cd . && ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
      const launcher = createDefaultPreviewLauncher();
      const proc = await launcher({
        projectId: "p-dash",
        slug: "dash",
        command: cmd,
        cwd: dir,
        env: buildPreviewEnv({ port, slug: "dash", dataRoot: dir }),
        logPath: join(dir, "preview.log"),
      });

      const innerPid = Number(await waitForFileContent(readyFile));
      expect(await probeLoopbackPort(port)).toBe(false);

      await proc.stop(3_000);
      // stop 兑现当下（零 sleep），内层监听进程必须已死且端口立即可重新绑定。
      expect(() => process.kill(innerPid, 0)).toThrow();
      expect(await probeLoopbackPort(port)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
