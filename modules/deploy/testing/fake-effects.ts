import type { CommandResult, Connection, RunOptions } from "@nexus/servers";
import type { Timers } from "@nexus/timers";
import type { ScriptName } from "../remote.ts";
import {
  extractTar,
  makeLink,
  mkdirP,
  readLink,
  removePath,
  shellIn,
  type FakeFiles,
} from "./fake-files.ts";
import type { FakeHost, FakeScriptEntry, FakeServerUpload } from "./fake-types.ts";
import { basename, waitMs } from "./fake-wait.ts";

/**
 * 假服务器的「这一支脚本在线上做什么」（2026-12-01 从 fake-server.ts 拆出来只为每个文件不超 400 行）：
 * 线上状态是一张表，命令改了它就跟着变——切换改 current、重启改 running、list 回 migrations、apply 把它清空、
 * 收尾真删目录；落了真目录（files）的几支同时动文件系统。回它正常的输出，不带编排的结局（结局由调用方定）。
 */

/** 执行器手里要给这一段用的几样。 */
export interface FakeWorld {
  /** 落真目录那半；没给就只在内存里演。 */
  files: FakeFiles | undefined;
  now(): Date;
  /** 等待用的定时器（健康检查「第几秒回 200」）；测试拨表就到点。 */
  timers: Timers;
  /** 传过去的文件（取码核对散列用）。 */
  uploads: readonly FakeServerUpload[];
  /** 服务器上有过的目录建立的先后序号（mkdir 递增）。 */
  order: { value: number };
}

export async function applyScript(
  world: FakeWorld,
  host: FakeHost,
  target: Connection,
  name: ScriptName,
  args: readonly string[],
  entry: FakeScriptEntry | undefined,
  runOptions: RunOptions,
): Promise<CommandResult> {
  const files = world.files;
  switch (name) {
    case "mkdir": {
      const dir = args[0] ?? "";
      if (files !== undefined) await mkdirP(files, dir);
      world.order.value += 1;
      host.dirs.set(dir, world.order.value);
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    case "fetch": {
      const [dir = "", incoming = "", expected = ""] = args;
      const uploaded = world.uploads.find(
        (item) => item.host === target.host && item.remotePath === incoming,
      );
      if (uploaded === undefined)
        return { stdout: "", stderr: "nexus-fetch: package missing", exitCode: 3 };
      if (uploaded.sha256 !== expected) {
        return { stdout: "", stderr: "nexus-fetch: checksum mismatch", exitCode: 4 };
      }
      if (files !== undefined) await extractTar(files, uploaded.localPath, dir);
      host.complete.add(dir);
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    case "step": {
      const [dir = "", command = ""] = args;
      if (files !== undefined && entry?.stdout === undefined) {
        return shellIn(files, dir, command, {
          timeoutMs: runOptions.timeoutMs,
          signal: runOptions.signal,
        });
      }
      if (entry?.clearsMigrations === true) host.migrations = [];
      return { stdout: entry?.stdout ?? host.migrations.join("\n"), stderr: "", exitCode: 0 };
    }
    case "switch": {
      const [projectDir = "", linkTarget = ""] = args;
      if (files !== undefined) await makeLink(files, `${projectDir}/current`, linkTarget);
      host.current = linkTarget;
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    case "discard": {
      const dir = args[0] ?? "";
      if (files !== undefined) {
        await removePath(files, dir);
        await removePath(files, `${dir}.incoming`);
      }
      host.dirs.delete(dir);
      host.complete.delete(dir);
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    case "unit": {
      const text = args[1] ?? "";
      if (host.unit === text) return { stdout: "unchanged\n", stderr: "", exitCode: 0 };
      host.unit = text;
      host.enabledAtBoot = true;
      return { stdout: "written\n", stderr: "", exitCode: 0 };
    }
    case "restart": {
      host.running = true;
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    case "status": {
      const lines: string[] = [];
      for (let index = 0; index + 2 < args.length; index += 3) {
        lines.push(
          `${String(index / 3)}\t${host.running ? "active" : "inactive"}\t${host.enabledAtBoot ? "enabled" : "disabled"}\t${String(host.healthStatus)}\t${host.version}`,
        );
      }
      return {
        stdout: entry?.stdout ?? `${lines.join("\n")}${lines.length > 0 ? "\n" : ""}`,
        stderr: "",
        exitCode: 0,
      };
    }
    case "health": {
      // 第几秒通过按注入的时钟算：测试拨表，这里读到的就是拨过的数。
      const startedAt = world.now().getTime();
      if (entry?.okAfterMs !== undefined) {
        await waitMs(world.timers, runOptions.signal, entry.okAfterMs, ["health"]);
      }
      if (host.healthStatus !== 200) return { stdout: "", stderr: "", exitCode: 1 };
      const seconds = Math.round((world.now().getTime() - startedAt) / 1_000);
      return { stdout: `${String(seconds)}\t${host.version}\n`, stderr: "", exitCode: 0 };
    }
    case "prune": {
      // 仿 PRUNE_SCRIPT（审查 D-03 之后多一个参数）：留「当前」和平台点名的那一个，releases/ 下其余的目录都删。
      // 假服务器的目录表里没有中转包（upload 不建目录），所以这里只删目录。
      const projectDir = args[0] ?? "";
      const previous = args[1] ?? "";
      const releasesDir = `${projectDir}/releases`;
      const currentDir = host.current === null ? undefined : `${projectDir}/${host.current}`;
      const previousDir = previous === "" ? undefined : `${projectDir}/${previous}`;
      const keep = new Set(
        [currentDir, previousDir].filter((dir): dir is string => dir !== undefined),
      );
      const removed: string[] = [];
      for (const dir of host.dirs.keys()) {
        if (!dir.startsWith(`${releasesDir}/`) || keep.has(dir)) continue;
        if (files !== undefined) await removePath(files, dir);
        host.dirs.delete(dir);
        host.complete.delete(dir);
        removed.push(`removed ${basename(dir)}`);
      }
      return {
        stdout: entry?.stdout ?? (removed.length > 0 ? `${removed.join("\n")}\n` : ""),
        stderr: "",
        exitCode: 0,
      };
    }
    case "readlink": {
      const projectDir = args[0] ?? "";
      const real = files === undefined ? undefined : await readLink(files, `${projectDir}/current`);
      const current = real ?? host.current;
      return current === null || current === undefined
        ? { stdout: "", stderr: "", exitCode: 1 }
        : { stdout: `${current}\n`, stderr: "", exitCode: 0 };
    }
  }
}
