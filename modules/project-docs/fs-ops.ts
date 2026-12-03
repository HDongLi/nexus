import { constants, createReadStream } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import type { EntryKind } from "./events.ts";
import type { Files, FsChild, FsStat, Resolution } from "./shared.ts";

/**
 * 文件系统那一层的真实现（设计 10「文档根与路径墙」的「解析之后仍在工程目录之内」，2026-12-03 T-0091）。
 * Windows 和 Linux 都是 Node 的 fs.realpath（异步）加 path.relative，代码只有一份：Windows 上 realpath 走系统调用解析
 * 符号链接和目录联接（junction），path.relative 在 Windows 上不分大小写地比、在 POSIX 上分——恰好是各自文件系统的语义
 * （设计 10：大小写不做归一）。不缓存 realpath 的结果：一次系统调用，便宜；缓存了链接换了就错。
 * 全部异步：请求路径上不写阻塞调用（铁律 10）。这里抛出去的只有 Node 的文件系统报错，由调用方归族（sentences.ts）。
 */

/** 一块至多这么多字节（设计 10「一片怎么落盘」第 6 步）。 */
const BLOCK_BYTES = 64 * 1024;

const codeOf = (err: unknown): string | undefined =>
  (err as { code?: unknown } | null)?.code as string | undefined;

/** 缺文件/缺目录的那几种码；别的照抛。 */
const isMissing = (err: unknown): boolean => codeOf(err) === "ENOENT";

/** 解出来的路径在不在 root 之内：空串是它自己；以 `..` 开头（一段）或是一个绝对路径（Windows 上跨盘）就是外面。 */
function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

const kindOf = (info: { isDirectory(): boolean }): EntryKind =>
  info.isDirectory() ? "directory" : "file";

/**
 * 文件夹解析成功时多带两样：工程目录解析到底的路径（最后一段是文件时要拿它比）；这一次解析建出来的目录，由上到下
 * （这一回请求被拒时调用方原样交回 removeEmptyDirs，盘上回到请求之前的样子，规格 PD-06、PD-18）。
 */
type FolderHit = { ok: true; absolute: string; rootReal: string; created: string[] };
type FolderResolution = FolderHit | Exclude<Resolution, { ok: true }>;

/** 跟着链接看一眼是不是文件夹；断了的链接（ENOENT）、指向文件的链接、环（ELOOP）都不算。 */
async function isDirectoryThrough(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isDirectory(),
    (err: unknown) => {
      const code = codeOf(err);
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return false;
      throw err;
    },
  );
}

export function createNodeFiles(root: string): Files {
  const projectDir = (projectId: string): string => join(root, projectId);

  /** 工程目录解析到底（它自己被换成链接时跟着解）；不在回 undefined。 */
  async function realRoot(projectId: string): Promise<string | undefined> {
    try {
      return await realpath(projectDir(projectId));
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
  }

  /**
   * 一个**文件夹**路径的写解析：一段一段往下走——不存在就 mkdir 递归建出来，是链接就解到底再比，是文件就 not_dir。
   * 空串是工程目录本身。
   *
   * 从**解析到底的工程目录**起步，不从拼出来的路径起步（2026-12-03 审查 D-03）：总目录自己经过一条目录联接或符号链接时，
   * 拼出来的路径不经 realpath，读的解析回来的却是真实路径——两样混着比，「移到它自己所在的文件夹」会被当成撞名，
   * 变空的上级也清不掉。设计的「总目录是启动时 resolve 过的」说的就是这件事，path.resolve 不解链接，得用 realpath。
   */
  async function folder(projectId: string, rel: string): Promise<FolderResolution> {
    // 工程目录不在就建出来（规格 PD-06：第一次有人往里写）；建了就记下，这一回被拒时一起收走。
    const created: string[] = [];
    const dir = projectDir(projectId);
    const hadRoot = await lstat(dir).then(
      () => true,
      (err: unknown) => {
        if (isMissing(err)) return false;
        throw err;
      },
    );
    await mkdir(dir, { recursive: true });
    const rootReal = await realRoot(projectId);
    if (rootReal === undefined) return { ok: false, reason: "missing" };
    if (!hadRoot) created.push(rootReal);
    if (rel === "") return { ok: true, absolute: rootReal, rootReal, created };
    let current = rootReal;
    const segments = rel.split("/");
    for (const [index, segment] of segments.entries()) {
      const next = join(current, segment);
      let info;
      try {
        info = await lstat(next);
      } catch (err) {
        if (!isMissing(err)) throw err;
        // 这一段不存在：从它起剩下的段一并建出来（刚建的都不是链接，不会顺着链接建到外面去）。2026-12-03 集成测试实弹：
        // 只建这一段就返回，三层深的路径把文件写进了第一层。
        const rest = segments.slice(index);
        const tail = join(current, ...rest);
        await mkdir(tail, { recursive: true });
        // 这一段不在，它下面的也都不在：建出来的就是从它到末尾的每一级。
        for (let depth = 1; depth <= rest.length; depth++)
          created.push(join(current, ...rest.slice(0, depth)));
        const real = await realpath(tail);
        return within(rootReal, real)
          ? { ok: true, absolute: real, rootReal, created }
          : { ok: false, reason: "outside" };
      }
      if (info.isSymbolicLink()) {
        // 目录联接和符号链接都走这里：解到底再比。断了的链接在 realpath 抛 ENOENT，调用方归「找不到」。
        const real = await realpath(next);
        if (!within(rootReal, real)) return { ok: false, reason: "outside" };
        current = real;
        continue;
      }
      if (info.isDirectory()) {
        current = next;
        continue;
      }
      return { ok: false, reason: "not_dir" };
    }
    return { ok: true, absolute: current, rootReal, created };
  }

  async function statOf(absolute: string): Promise<FsStat | undefined> {
    try {
      const info = await stat(absolute);
      return { kind: kindOf(info), size: info.size, modifiedAt: info.mtime };
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
  }

  /**
   * 读的解析：整条 realpath。不在的时候去看它的上一级——上一级解析到工程目录之外，这条路径也算外面。
   * 一个还不存在的名字躲在指向外面的链接之下时，realpath 只报「找不到」，不查上一级就会把它当成工程里一个空位置
   * （2026-12-03 集成测试实弹：探测 `外链/新.bin` 回了 0 字节，该回 400）。
   */
  async function readWithin(
    projectDirectory: string,
    rel: string,
    rootReal: string,
  ): Promise<Resolution> {
    const candidate = rel === "" ? projectDirectory : join(projectDirectory, ...rel.split("/"));
    let real: string;
    try {
      real = await realpath(candidate);
    } catch (err) {
      const code = codeOf(err);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const cut = rel.lastIndexOf("/");
      if (cut < 0) return { ok: false, reason: "missing" };
      const parent = await readWithin(projectDirectory, rel.slice(0, cut), rootReal);
      if (!parent.ok) return parent;
      return code === "ENOTDIR"
        ? { ok: false, reason: "not_dir" }
        : { ok: false, reason: "missing" };
    }
    return within(rootReal, real) ? { ok: true, absolute: real } : { ok: false, reason: "outside" };
  }

  return {
    projectDir,

    async resolveRead(projectId, rel) {
      const rootReal = await realRoot(projectId);
      if (rootReal === undefined) return { ok: false, reason: "missing" };
      return readWithin(projectDir(projectId), rel, rootReal);
    },

    /**
     * 目标是文件夹：整条按上面 folder 的规矩走。目标是文件：父文件夹建出来，最后一段自己不建（文件由调用方建）；
     * 最后一段是链接就解到底（写在它指向的东西上），是文件夹就 not_dir。
     */
    async resolveWrite(projectId, rel, leaf) {
      if (leaf === "directory") {
        const resolved = await folder(projectId, rel);
        return resolved.ok
          ? { ok: true, absolute: resolved.absolute, created: resolved.created }
          : resolved;
      }
      const cut = rel.lastIndexOf("/");
      const parent = cut < 0 ? "" : rel.slice(0, cut);
      const name = cut < 0 ? rel : rel.slice(cut + 1);
      const resolved = await folder(projectId, parent);
      if (!resolved.ok) return resolved;
      const next = join(resolved.absolute, name);
      const info = await lstat(next).catch((err: unknown) => {
        if (isMissing(err)) return undefined;
        throw err;
      });
      const created = { created: resolved.created };
      if (info === undefined) return { ok: true, absolute: next, ...created };
      if (info.isSymbolicLink()) {
        const real = await realpath(next);
        return within(resolved.rootReal, real)
          ? { ok: true, absolute: real, ...created }
          : { ok: false, reason: "outside" };
      }
      return info.isDirectory()
        ? { ok: false, reason: "not_file" }
        : { ok: true, absolute: next, ...created };
    },

    stat: statOf,

    async children(absolute) {
      const entries = await readdir(absolute, { withFileTypes: true });
      const stats: FsChild[] = await Promise.all(
        entries.map(async (entry) => {
          const path = join(absolute, entry.name);
          // 跟着链接看种类和大小（列目录看得到正在上传的文件，规格 PD-23）；断了的链接按它自己算。
          const info = await stat(path).catch((err: unknown) => {
            if (isMissing(err)) return lstat(path);
            throw err;
          });
          return {
            name: entry.name,
            kind: kindOf(info),
            size: info.size,
            modifiedAt: info.mtime,
            link: entry.isSymbolicLink(),
          };
        }),
      );
      return stats;
    },

    async hasChildFolder(absolute) {
      const entries = await readdir(absolute, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) return true;
        if (entry.isSymbolicLink() && (await isDirectoryThrough(join(absolute, entry.name))))
          return true;
      }
      return false;
    },

    async exists(absolute) {
      return lstat(absolute).then(
        () => true,
        (err: unknown) => {
          if (isMissing(err) || codeOf(err) === "ENOTDIR") return false;
          throw err;
        },
      );
    },

    async mkdir(absolute) {
      try {
        await mkdir(absolute);
        return "created";
      } catch (err) {
        if (codeOf(err) === "EEXIST") return "exists";
        throw err;
      }
    },

    async createFile(absolute) {
      try {
        const handle = await open(absolute, "wx");
        await handle.close();
        return "created";
      } catch (err) {
        if (codeOf(err) === "EEXIST") return "exists";
        throw err;
      }
    },

    rename: (from, to) => rename(from, to),
    copy: (from, to) => cp(from, to, { recursive: true, force: false, errorOnExist: true }),

    async remove(absolute) {
      const total = { kind: "file" as EntryKind, files: 0, bytes: 0 };
      // 先数清再删（规格 PD-32）：lstat，不跟着链接走——链接本身算一个文件，不碰它指向的。
      const count = async (path: string): Promise<void> => {
        const info = await lstat(path);
        if (info.isDirectory()) {
          for (const name of await readdir(path)) await count(join(path, name));
          return;
        }
        total.files += 1;
        total.bytes += info.size;
      };
      const top = await lstat(absolute);
      total.kind = kindOf(top);
      await count(absolute);
      await rm(absolute, { recursive: true, force: false });
      return total;
    },

    async pruneEmptyDirs(absolute, stopBefore) {
      // 终点也解析到底（2026-12-03 审查 D-03）：调用方交进来的工程目录是拼出来的，absolute 是解析过的；
      // 总目录经过链接时两个写法不一样，一比就当成「外面」，一级都不清。
      const stop = await realpath(stopBefore).catch((err: unknown) => {
        if (isMissing(err)) return stopBefore;
        throw err;
      });
      let current = dirname(absolute);
      for (;;) {
        const rel = relative(stop, current);
        if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return;
        try {
          await rmdir(current);
        } catch {
          // 不空（别的上传刚建了东西）、已经不在、不是文件夹：都停。
          return;
        }
        current = dirname(current);
      }
    },

    async openForWrite(absolute, options) {
      const existed = await lstat(absolute).then(
        () => true,
        (err: unknown) => {
          if (isMissing(err)) return false;
          throw err;
        },
      );
      // 不带 O_TRUNC、不带 O_APPEND：位置由调用方一块一块给，截不截由 replace 定。
      const handle = await open(absolute, constants.O_RDWR | constants.O_CREAT);
      try {
        if (options.replace) await handle.truncate(0);
        const info = await handle.stat();
        return {
          size: options.replace ? 0 : info.size,
          created: !existed,
          truncate: (length) => handle.truncate(length),
          write: (chunk, position) =>
            handle.write(chunk, 0, chunk.byteLength, position).then(() => undefined),
          close: () => handle.close(),
        };
      } catch (err) {
        await handle.close();
        throw err;
      }
    },

    /** 只收列出来的这些目录，自下而上；哪一级不空（别的请求刚建了东西）就停。 */
    async removeEmptyDirs(dirs) {
      for (const dir of [...dirs].reverse()) {
        try {
          await rmdir(dir);
        } catch {
          return;
        }
      }
    },

    discard: (absolute) => unlink(absolute),

    readFile: (absolute) => readFile(absolute),
    writeFile: (absolute, content) => writeFile(absolute, content, "utf8"),

    stream(absolute, length) {
      if (length <= 0)
        return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
      const node = createReadStream(absolute, {
        start: 0,
        end: length - 1,
        highWaterMark: BLOCK_BYTES,
      });
      return Readable.toWeb(node) as ReadableStream<Uint8Array>;
    },
  };
}
