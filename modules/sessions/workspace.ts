import type { GitRunner } from "@nexus/projects";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import type { WorkspaceExtractor } from "./shared.ts";

/**
 * 说会话的检出（规格 A-15）的缺省实现。拆出这个文件只因为铁律 8 的行数上限：
 * 会话的一生在 lifecycle.ts，"怎么抽检出"在这里。
 */

/**
 * 说会话的检出怎么抽（规格 A-15：默认分支当时提交的一份检出、里面没有 .git——代理改了什么平台一概不收，
 * 一个纯目录连提交的入口都没有）。缺省实现：`git archive` 直接写一个 tar 文件，`tar -x` 解到目标目录。
 * 不走执行器的 stdout：tar 是二进制流，执行器的文本输出会把它解坏（2026-11-29 实现定下）。
 */
export function createArchiveExtractor(deps: {
  git: GitRunner;
  scratchDir: string;
}): WorkspaceExtractor {
  return async ({ repoPath, branch, targetDir }) => {
    await mkdir(targetDir, { recursive: true });
    await mkdir(deps.scratchDir, { recursive: true });
    const archivePath = join(deps.scratchDir, `${randomUUID()}.tar`);
    try {
      await deps.git.run(["archive", "--format=tar", "-o", archivePath, branch], repoPath);
      await extractTar(archivePath, targetDir);
    } finally {
      await rm(archivePath, { force: true }).catch(() => undefined);
    }
  };
}

/**
 * tar 的路径一律用相对目标目录的写法：GNU tar 把带盘号的绝对路径当成「主机:路径」的远程文件
 * （"tar: Cannot connect to C: resolve failed"，2026-11-29 集成测试实弹）；相对路径在
 * Windows 的 GNU tar 与系统 bsdtar、Linux 的 tar 上行为一致。检出目录是 tar 的工作目录。
 */
function extractTar(archivePath: string, targetDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tar = spawn("tar", ["-xf", relative(targetDir, archivePath), "-C", "."], {
      cwd: targetDir,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    tar.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    tar.on("error", (err: Error) => {
      // ENOENT 有两个来路：tar 不在 PATH 上，或者 cwd 已经被删了。把目录在不在写进去，一眼分清。
      // 查存在用异步的（闸不许请求路径上有同步文件调用）。
      void access(targetDir)
        .then(
          () => true,
          () => false,
        )
        .then((dirThere: boolean) => {
          reject(new Error(`tar 没能起起来：${err.message}｜目录存在：${String(dirThere)}`));
        });
    });
    tar.on("close", (code) => {
      if (code === 0) resolve();
      // 目录在不在也写进去：spawn ENOENT 多半是 cwd 没了，不是 tar 不在（2026-11-29 实弹）。
      else
        void access(targetDir)
          .then(
            () => true,
            () => false,
          )
          .then((dirThere: boolean) => {
            reject(
              new Error(
                `tar 解包失败（退出码 ${String(code)}）：${stderr.slice(-300)}｜目录存在：${String(dirThere)}`,
              ),
            );
          });
    });
  });
}
