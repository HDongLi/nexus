import { ExecutorError } from "@nexus/servers";
import { execFile } from "node:child_process";
import { mkdir, readdir, readlink, rename, rm, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * 假服务器的「真目录」那一半（设计 06b「执行器往下加的三样」第 3 样，2026-11-30）：把远端路径映射到平台这边的一个目录下，
 * 取码把传到的包用系统的 tar 解开落到映射后的发布目录，切换用 fs.symlink 加 fs.rename（真符号链接），构建、列出迁移、
 * 执行迁移真的在一个目录里跑（sh -c）。
 *
 * 每一样都要看这台机器做不做得到：tar、sh 在不在 PATH 上，建不建得了符号链接（Windows 开发机没有特权时 EPERM），
 * 改名盖不盖得住一个已有的链接。各自试一次、按能力判，不用 process.platform 判——Windows 开了开发者模式的机器
 * 建得了链接，也该跑能跑的那几条。试不出来的用例在名字里写明原因后跳过；tar 不在是环境错，不当回归（设计 06b「遗留」）。
 */

export interface FakeFiles {
  root: string;
}

export interface FakeFilesCapability {
  /** 建得了符号链接（第一次切换要它）。Windows 上没有特权时 EPERM。 */
  canSymlink: boolean;
  /**
   * 改名盖得住一个已有的符号链接（第二次及以后的切换要它，规格 RL-43 那条用例的前提）。
   * Windows 上建得了链接的机器（开了开发者模式）也不许这么改名（2026-11-30 实弹：EPERM）；Linux 的持续集成上做得到。
   */
  canReplaceLink: boolean;
  hasTar: boolean;
  hasShell: boolean;
}

/**
 * 远端路径映射到本机：<root><远端路径>。远端路径都是 / 开头的绝对路径（commands.ts 之前已校验）。
 * 一律给正斜杠：Windows 上反斜杠到了 GNU tar（Git 自带的那一个）手里被当成转义吃掉
 * （2026-11-30 实弹：\1 成了八进制），Node 的文件接口和两种 tar 都认正斜杠。
 */
export function localOf(files: FakeFiles, remotePath: string): string {
  return join(files.root, remotePath).split("\\").join("/");
}

/** 在临时目录里真建一个符号链接试一次；建不了（Windows 上没有特权时 EPERM）就是建不了。 */
export async function probeSymlink(root: string): Promise<boolean> {
  const base = join(root, "probe");
  await mkdir(base, { recursive: true });
  try {
    await symlink(join(base, "target"), join(base, "link"), "dir");
    return true;
  } catch {
    return false;
  }
}

/** 再试一次「新建临时链接、改名盖住已有的那个」（仿 SWITCH_SCRIPT 的后半段）；做不做得到都回得出结论，不抛。 */
async function probeReplaceLink(root: string): Promise<boolean> {
  const base = join(root, "probe-replace");
  await mkdir(base, { recursive: true });
  try {
    await symlink(join(base, "target"), join(base, "link"), "dir");
    await symlink(join(base, "other"), join(base, "link.next"), "dir");
    await rename(join(base, "link.next"), join(base, "link"));
    return true;
  } catch {
    return false;
  }
}

function canRun(executable: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(executable, args, { timeout: 10_000, windowsHide: true }, (error) => resolve(!error));
  });
}

/** 四样各试一次。测试现场在装配之前调它，按结果决定哪些用例跳过。 */
export async function probeFakeFiles(root: string): Promise<FakeFilesCapability> {
  const [canSymlink, canReplaceLink, hasTar, hasShell] = await Promise.all([
    probeSymlink(root).catch(() => false),
    probeReplaceLink(root).catch(() => false),
    canRun("tar", ["--version"]),
    canRun("sh", ["-c", "true"]),
  ]);
  return { canSymlink, canReplaceLink, hasTar, hasShell };
}

export function createFakeFiles(root: string): FakeFiles {
  return { root };
}

export async function mkdirP(files: FakeFiles, remotePath: string): Promise<void> {
  await mkdir(localOf(files, remotePath), { recursive: true });
}

/**
 * 用系统的 tar 把一份包解到一个远端目录。tar 不在 PATH 上、或者解不开，抛环境错（带 tar 的原话，只进测试输出）。
 * 站在包所在的目录里、只给它文件名：GNU tar（Git 自带的那一个在 Windows 上排在 PATH 前面）把 `C:\…` 里的 `C:` 当成
 * 「主机:文件」去连（2026-11-30 实弹：tar: Cannot connect to C），文件名里没有冒号就没事；bsdtar 两种写法都认。
 */
export async function extractTar(
  files: FakeFiles,
  archive: string,
  remoteDir: string,
): Promise<void> {
  const target = localOf(files, remoteDir);
  await mkdir(target, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    execFile(
      "tar",
      ["-xf", basename(archive), "-C", target],
      { cwd: dirname(archive), timeout: 60_000, windowsHide: true },
      (error, stderr) => {
        if (error) reject(new Error(`tar 没有解开这个包：${error.message} ${stderr}`));
        else resolve();
      },
    );
  });
}

export async function removePath(files: FakeFiles, remotePath: string): Promise<void> {
  await rm(localOf(files, remotePath), { recursive: true, force: true });
}

/** 仿 SWITCH_SCRIPT：新建临时链接，再把它一次改名成那个链接（相对目标，和真脚本一样）。 */
export async function makeLink(
  files: FakeFiles,
  remoteLink: string,
  relativeTarget: string,
): Promise<void> {
  const link = localOf(files, remoteLink);
  const next = `${link}.next`;
  await rm(next, { recursive: true, force: true });
  await symlink(relativeTarget, next, "dir");
  await rename(next, link);
}

/** 仿 READLINK_SCRIPT：读那个链接指向哪（它存的目标原样回）；不是链接、不存在回 undefined。 */
export async function readLink(files: FakeFiles, remoteLink: string): Promise<string | undefined> {
  try {
    return await readlink(localOf(files, remoteLink));
  } catch {
    return undefined;
  }
}

export async function listDir(files: FakeFiles, remoteDir: string): Promise<string[]> {
  return readdir(localOf(files, remoteDir)).catch(() => []);
}

/** 仿 STEP_SCRIPT：进一个目录、sh -c 一条命令，回真实的退出码和输出。 */
export function shellIn(
  files: FakeFiles,
  remoteDir: string,
  command: string,
  options: { timeoutMs: number; signal?: AbortSignal | undefined },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "sh",
      ["-c", command],
      {
        cwd: localOf(files, remoteDir),
        encoding: "utf8",
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        options.signal?.removeEventListener("abort", onAbort);
        if (options.signal?.aborted === true) {
          reject(
            new ExecutorError({
              kind: "aborted",
              exitCode: null,
              stderr,
              command: ["sh", "-c", command],
            }),
          );
          return;
        }
        resolve({
          stdout,
          stderr,
          exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0,
        });
      },
    );
    const onAbort = (): void => {
      child.kill("SIGKILL");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
