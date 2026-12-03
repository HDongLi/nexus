import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CALL_SCRIPT,
  createProjectServer,
  INGEST_PATH,
  MKDIR_SCRIPT,
  REMOVE_SCRIPT,
  STAT_SCRIPT,
} from "@nexus/data-jobs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * 真脚本对着真服务跑（规格 DJ-68、DJ-70、DJ-72、DJ-73；设计 09「派工那一跳」的「调」，2026-12-03 T-0089）：
 * 调工程那一支对着仓里的参考工程（按契约只认两个请求头）真跑——假交接执行器里「调」是演的，脚本里的错谁都看不见
 * （2026-11-30 探健康那支的同款教训）。三级回退各跑一遍；备目录、看成品、清交接目录三支对着临时目录跑。
 *
 * 机器上没有能用的 bash（Windows 上只认 Git 自带的那个）、没有哪一级工具的，那一条用例跳过。
 * 强制走某一级的办法是把 PATH 换成一个只放那几样工具的目录（符号链接）：Windows 的开发机上不稳，只在 Linux 上跑；
 * Git 自带的那个环境里 curl 不在 /usr/bin，把 PATH 换成 /usr/bin 就落到第三级。
 */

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

function run(
  script: string,
  args: readonly string[],
  options: {
    path?: string | undefined;
    cwd?: string | undefined;
    shell?: "sh" | "bash" | undefined;
  } = {},
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    execFile(
      options.shell === "sh" ? "sh" : BASH_BIN,
      ["-c", script, "nexus-datajob", ...args],
      {
        encoding: "utf8",
        // 工具自己的时限由用例给到秒级；这里 20 秒还没退就判这一条没跑成。
        timeout: 20_000,
        windowsHide: true,
        cwd: options.cwd,
        env: options.path === undefined ? process.env : { ...process.env, PATH: options.path },
      },
      (error, stdout) => {
        // 起不来、被这里的 20 秒杀掉（code 不是数字）都算这一条没跑成；脚本自己的退出码原样带回。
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
  room ??= await mkdtemp(join(tmpdir(), "nexus-datajob-probe-"));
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
const msys = shell && process.platform === "win32";
// 强制走某一级回退要靠符号链接拼一个 PATH：Windows 的开发机上不稳，这两组只在 Linux 上跑（持续集成会跑到）。
const forceable = shell && process.platform !== "win32";
const HAS_CURL = shell && where("curl") !== undefined;
const WGET = forceable ? await only(["wget", "sed", "tail", "head", "rm"]) : undefined;
/** 只有 bash（/dev/tcp）的那一级：Linux 上拼一个目录；Git 自带的那个环境里 /usr/bin 本来就没有 curl、wget。 */
const BASH_ONLY = msys
  ? "/usr/bin"
  : forceable
    ? await only(["bash", "sed", "head", "cat", "wc"])
    : undefined;

const lines = (out: string): string[] => out.replace(/\n$/u, "").split("\n");
const lastLine = (out: string): string => lines(out).at(-1) ?? "";
const firstLine = (out: string): string => lines(out)[0] ?? "";
const BODY = '{"staged_path":"in.bin","filename":"in.bin"}';

let work: string;
let project: Awaited<ReturnType<typeof createProjectServer>>;
let closedPort = 0;

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "nexus-datajob-probe-work-"));
  await writeFile(join(work, "request.json"), BODY);
  await writeFile(join(work, "in.bin"), "payload");
  // 一个大一点的请求体（约 34 KB）：工程没读完请求体就回话时，连接在平台还在发的时候就被对端关了。
  await writeFile(
    join(work, "big.json"),
    JSON.stringify({
      out_path: "/x/o.zip",
      filename: "o.zip",
      ids: Array.from({ length: 6000 }, (_, i) => i),
    }),
  );
  project = await createProjectServer({ resolvePath: (path) => join(work, path) });
  // 没人应答的端口：先听着再关掉，这个端口号此刻没有人用。
  const probe = (await import("node:http")).createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (address === null || typeof address === "string") throw new Error("探测用的端口拿不到端口号");
  closedPort = address.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
});

afterAll(async () => {
  await project.close();
  for (const dir of [work, room])
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

describe.skipIf(!shell)("调工程那一支：正文在前、状态码在最后一行，退出码按情形", () => {
  describe.skipIf(!HAS_CURL)("有 curl", () => {
    it("工程没读请求体就回话（没接入的路径回 404、认不得请求头回 401）：拿得到状态码，退出 0（2026-12-03 审查 D-08 的对照）", async () => {
      for (const [path, body, script, status] of [
        ["/api/nope", "request.json", CALL_SCRIPT, "404"],
        ["/api/nope", "big.json", CALL_SCRIPT, "404"],
        [
          INGEST_PATH,
          "big.json",
          CALL_SCRIPT.replaceAll("X-Nexus-User: nexus-queue", "X-Other-User: nexus-queue"),
          "401",
        ],
      ] as const) {
        const ran = await run(script, [String(project.port), path, body, "10"], { cwd: work });
        expect(ran.code, `${path} ${body}`).toBe(0);
        expect(lastLine(ran.stdout), `${path} ${body}`).toBe(status);
      }
    });

    it("参考工程回 200：退出 0，最后一行是 200，正文是工程的回应；请求体逐字节等于请求体文件，带着契约里的两个请求头", async () => {
      const before = project.calls.length;
      const ran = await run(
        CALL_SCRIPT,
        [String(project.port), INGEST_PATH, "request.json", "10"],
        { cwd: work },
      );
      expect(ran.code).toBe(0);
      expect(lastLine(ran.stdout)).toBe("200");
      expect(firstLine(ran.stdout)).toBe('{"ok":true}');
      const call = project.calls[before];
      expect(call?.method).toBe("POST");
      expect(call?.path).toBe(INGEST_PATH);
      expect(call?.body).toEqual({ staged_path: "in.bin", filename: "in.bin" });
      expect(call?.staged?.toString()).toBe("payload");
      expect(call?.headers["x-nexus-user"]).toBe("nexus-queue");
      expect(call?.headers["x-nexus-role"]).toBe("admin");
      expect(call?.headers["content-type"]).toBe("application/json");
    });

    it("工程回 404（没接入）：最后一行是 404，退出 0；正文只留前 4 KiB", async () => {
      project.set("ingest", { status: 404, body: "x".repeat(6000) });
      const ran = await run(
        CALL_SCRIPT,
        [String(project.port), INGEST_PATH, "request.json", "10"],
        { cwd: work },
      );
      expect(ran.code).toBe(0);
      expect(lastLine(ran.stdout)).toBe("404");
      expect(ran.stdout.length).toBeLessThan(4100 + 8);
      project.set("ingest", { status: 200 });
    });

    it("没人应答的端口：退出 3；请求体文件不在：退出 3；工程挂到工具自己的时限：退出 4", async () => {
      expect(
        (
          await run(CALL_SCRIPT, [String(closedPort), INGEST_PATH, "request.json", "5"], {
            cwd: work,
          })
        ).code,
      ).toBe(3);
      expect(
        (
          await run(CALL_SCRIPT, [String(project.port), INGEST_PATH, "no-such-file.json", "5"], {
            cwd: work,
          })
        ).code,
      ).toBe(3);
      project.set("ingest", { status: 200, hang: true, hangTimeoutMs: 60_000 });
      try {
        const started = Date.now();
        const ran = await run(
          CALL_SCRIPT,
          [String(project.port), INGEST_PATH, "request.json", "1"],
          { cwd: work },
        );
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(ran.code).toBe(4);
      } finally {
        project.release("ingest");
        project.set("ingest", { status: 200 });
      }
    });
  });

  describe.skipIf(WGET === undefined)("没有 curl、有 wget", () => {
    it("200：正文在前；404：最后一行是 404；没人应答：退出 3", async () => {
      const ok = await run(CALL_SCRIPT, [String(project.port), INGEST_PATH, "request.json", "10"], {
        cwd: work,
        path: WGET,
      });
      expect(ok.code).toBe(0);
      expect(lastLine(ok.stdout)).toBe("200");
      expect(firstLine(ok.stdout)).toBe('{"ok":true}');
      project.set("ingest", { status: 404 });
      try {
        const missing = await run(
          CALL_SCRIPT,
          [String(project.port), INGEST_PATH, "request.json", "10"],
          { cwd: work, path: WGET },
        );
        expect(missing.code).toBe(0);
        expect(lastLine(missing.stdout)).toBe("404");
      } finally {
        project.set("ingest", { status: 200 });
      }
      expect(
        (
          await run(CALL_SCRIPT, [String(closedPort), INGEST_PATH, "request.json", "5"], {
            cwd: work,
            path: WGET,
          })
        ).code,
      ).toBe(3);
      // 这一级在请求体文件旁边落了两个临时文件，用完要清掉。
      expect(
        await stat(join(work, "request.json.body")).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
    });
  });

  describe.skipIf(BASH_ONLY === undefined)("只有 bash（/dev/tcp）", () => {
    it("工程没读请求体就回话（没接入的路径回 404、认不得请求头回 401）：读回应的那一支先起，照样拿得到状态码、退出 0；临时文件用完删掉（2026-12-03 审查 D-08）", async () => {
      for (const [path, body, script, status] of [
        ["/api/nope", "request.json", CALL_SCRIPT, "404"],
        ["/api/nope", "big.json", CALL_SCRIPT, "404"],
        [
          INGEST_PATH,
          "big.json",
          CALL_SCRIPT.replaceAll("X-Nexus-User: nexus-queue", "X-Other-User: nexus-queue"),
          "401",
        ],
      ] as const) {
        const ran = await run(script, [String(project.port), path, body, "10"], {
          cwd: work,
          path: BASH_ONLY,
        });
        expect(ran.code, `${path} ${body}`).toBe(0);
        expect(lastLine(ran.stdout), `${path} ${body}`).toBe(status);
      }
      for (const name of ["request.json.response", "big.json.response"])
        expect(
          await stat(join(work, name)).then(
            () => true,
            () => false,
          ),
          name,
        ).toBe(false);
    });

    it("200：正文在前；404：最后一行是 404；没人应答：退出 3", async () => {
      const ok = await run(CALL_SCRIPT, [String(project.port), INGEST_PATH, "request.json", "10"], {
        cwd: work,
        path: BASH_ONLY,
      });
      expect(ok.code).toBe(0);
      expect(lastLine(ok.stdout)).toBe("200");
      expect(firstLine(ok.stdout)).toBe('{"ok":true}');
      project.set("ingest", { status: 404 });
      try {
        const missing = await run(
          CALL_SCRIPT,
          [String(project.port), INGEST_PATH, "request.json", "10"],
          { cwd: work, path: BASH_ONLY },
        );
        expect(missing.code).toBe(0);
        expect(lastLine(missing.stdout)).toBe("404");
      } finally {
        project.set("ingest", { status: 200 });
      }
      expect(
        (
          await run(CALL_SCRIPT, [String(closedPort), INGEST_PATH, "request.json", "5"], {
            cwd: work,
            path: BASH_ONLY,
          })
        ).code,
      ).toBe(3);
    });
  });
});

describe.skipIf(!shell)("备目录、看成品、清交接目录三支（POSIX sh）", () => {
  it("备目录：三层不存在也建成；看成品：不在退出 3、空文件退出 4、非空退出 0；清交接目录：整个目录没了", async () => {
    const cwd = work;
    const dir = "srv/apps/demo-project/data-jobs/demo-job";
    expect((await run(MKDIR_SCRIPT, [dir], { cwd, shell: "sh" })).code).toBe(0);
    expect((await stat(join(cwd, dir))).isDirectory()).toBe(true);
    const file = `${dir}/out.zip`;
    expect((await run(STAT_SCRIPT, [file], { cwd, shell: "sh" })).code).toBe(3);
    await writeFile(join(cwd, file), "");
    expect((await run(STAT_SCRIPT, [file], { cwd, shell: "sh" })).code).toBe(4);
    await writeFile(join(cwd, file), "done");
    expect((await run(STAT_SCRIPT, [file], { cwd, shell: "sh" })).code).toBe(0);
    expect((await run(REMOVE_SCRIPT, [dir], { cwd, shell: "sh" })).code).toBe(0);
    await expect(stat(join(cwd, dir))).rejects.toThrow();
    // 请求体文件这一层还在（清的只是交接目录）。
    expect(await readFile(join(cwd, "request.json"), "utf8")).toBe(BODY);
  });
});
