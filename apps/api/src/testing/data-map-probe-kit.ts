import { SCRIPT_ARG0 } from "@nexus/data-map";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 数据地图两支远端脚本的探测公用件（2026-12-04 审查 D-01、D-03 各补一条之后探测文件过了 400 行，照铁律 8 拆出来）：
 * 这台机器跑不跑得了、拿系统的 POSIX 外壳对临时目录跑一支脚本、建文件并定修改时刻、一个探测文件自己的临时目录。
 * 只有 *.integration.test.ts 会 import 它。不连任何服务器、不要数据库。
 */

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** 起得来才算跑得了：模块加载时问一次（describe.skipIf 要在收集用例时就知道）。 */
function canRun(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 20_000, windowsHide: true }, (error) =>
      resolve(error === null),
    );
  });
}

/** sh、stat、du 都在才跑得了（Windows 开发机上有 Git 自带的那几个，会跑）。 */
export const hasPosixTools =
  (await canRun("sh", ["-c", "stat -c '%s %Y' . && du -sk ."])) &&
  (await canRun("du", ["-sk", "."]));

/** 造文件的基准时刻（纪元秒）和它的 ISO 写法。 */
export const EPOCH = 1_700_000_000;
export const EPOCH_ISO = new Date(EPOCH * 1000).toISOString();

/** 跑一支脚本：参数照执行器拼命令的形状（sh -c 脚本、$0、位置参数）。远端的退出码原样带回。 */
export function run(script: string, args: readonly string[], cwd: string): Promise<Ran> {
  return new Promise((resolve, reject) => {
    execFile(
      "sh",
      ["-c", script, SCRIPT_ARG0, ...args],
      { timeout: 30_000, windowsHide: true, encoding: "utf8", cwd },
      (error, stdout, stderr) => {
        // 起不来、超时都算没跑成；远端的退出码原样带回。
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({ code: error ? (error.code as number) : 0, stdout, stderr });
      },
    );
  });
}

/** 一律给正斜杠：Windows 的临时目录路径交给 sh 也要它认得。 */
export const posix = (path: string): string => path.split("\\").join("/");

export async function file(path: string, content: string, mtimeEpoch = EPOCH): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content, "utf8");
  const at = new Date(mtimeEpoch * 1000);
  await utimes(path, at, at);
}

/**
 * 一个探测文件自己的临时目录：beforeAll 里 make()，afterAll 里 drop()；dir() 拼它下面的路径。
 * 两个探测文件各建各的——文件可以并跑，共用一个目录会互相删。
 */
export function probeDir(prefix: string): {
  dir(...parts: string[]): string;
  make(): Promise<void>;
  drop(): Promise<void>;
} {
  let root = "";
  return {
    dir: (...parts) => join(root, ...parts),
    async make() {
      root = await mkdtemp(join(tmpdir(), prefix));
    },
    async drop() {
      if (root !== "") await rm(root, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
