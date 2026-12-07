import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * 异地容灾本地暂存目录与流式哈希工具（规格 DR-06、DR-12、DR-14；设计 P6 §1.4）。
 * 全异步实现，严禁任何 *Sync 调用；目录固定 0700，暂存文件固定 0600，收场与重启均彻底清扫。
 */

export interface HashedFile {
  sizeBytes: number;
  sha256: string;
  md5Base64: string;
}

async function chmodBestEffort(path: string, mode: number): Promise<void> {
  if (process.platform === "win32") return;
  await chmod(path, mode);
}

export async function ensureStagingRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmodBestEffort(root, 0o700);
}

export async function createRunStagingDir(root: string, runId: string): Promise<string> {
  await ensureStagingRoot(root);
  const runDir = join(root, runId);
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await chmodBestEffort(runDir, 0o700);
  return runDir;
}

export async function secureStagingFile(filePath: string): Promise<void> {
  await chmodBestEffort(filePath, 0o600);
}

/** 单遍流式计算本地暂存文件的精确字节数、SHA-256 与 Content-MD5（零全量缓冲）。 */
export function hashFile(filePath: string, signal?: AbortSignal): Promise<HashedFile> {
  return new Promise<HashedFile>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error("aborted"));
      return;
    }
    const sha256 = createHash("sha256");
    const md5 = createHash("md5");
    let sizeBytes = 0;
    let settled = false;
    const stream = createReadStream(filePath);

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      stream.destroy();
      cb();
    };
    const onAbort = (): void => {
      finish(() => reject(new Error("aborted")));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      sizeBytes += buf.length;
      sha256.update(buf);
      md5.update(buf);
    });
    stream.on("error", (err) => finish(() => reject(err)));
    stream.on("end", () =>
      finish(() =>
        resolve({
          sizeBytes,
          sha256: sha256.digest("hex"),
          md5Base64: md5.digest("base64"),
        }),
      ),
    );
  });
}

export async function removeFileQuietly(filePath: string): Promise<void> {
  await rm(filePath, { force: true }).catch(() => undefined);
}

export async function removeDirQuietly(dirPath: string): Promise<void> {
  await rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * 启动对账清扫暂存根目录下的残余子项（规格 DR-14）：
 * 若目录不存在绝不新建，保持「未配置时零创建 DR_STAGING_ROOT」纪律。
 */
export async function cleanStagingRoot(root: string): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  for (const entry of entries) {
    await rm(join(root, entry), { recursive: true, force: true });
  }
  return entries.length;
}
