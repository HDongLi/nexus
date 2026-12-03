import { join } from "node:path";
import { appendChunk, createUploadLocks, type ChunkInput, type ChunkResult } from "./append.ts";
import { beginUpload, probeUpload, type BeginResult } from "./begin.ts";
import { listEntries, listFolders, searchEntries, type EntryList } from "./browse.ts";
import { createDirectory, createFile } from "./create.ts";
import { copyEntry, deleteEntry, moveEntry, renameEntry } from "./change.ts";
import { openDownload, type Download } from "./download.ts";
import type { UploadRow } from "./schema.ts";
import type { EntryShape } from "./schemas.ts";
import { failUpload, finishUpload, type FinishResult } from "./settle.ts";
import { createSweeper, sweepRound, type Sweeper } from "./sweeper.ts";
import {
  PROJECT_NOT_FOUND,
  visible,
  type Caller,
  type Failure,
  type ProjectDocsContext,
} from "./shared.ts";
import { readText, writeText } from "./text.ts";

/**
 * 门面，只做分派（设计 10「文件怎么分」的 service.ts，2026-12-03 T-0091）：路由处理函数、组合根、清扫只认它。
 * 业务在各用例文件；这一行到 300 行是上限，超了就拆，不调限额。
 */

export type Removed = { removed: "directory" | "file"; files: number; bytes: number };
type EntryResult = Promise<{ entry: EntryShape } | Failure>;
type Trace = string | undefined;

export interface ProjectDocsService {
  list(caller: Caller, projectId: string, path: string | undefined): Promise<EntryList | Failure>;
  folders(
    caller: Caller,
    projectId: string,
    path: string | undefined,
  ): Promise<{ entries: EntryShape[] } | Failure>;
  createDirectory(caller: Caller, projectId: string, path: string, traceId?: Trace): EntryResult;
  createFile(caller: Caller, projectId: string, path: string, traceId?: Trace): EntryResult;
  rename(
    caller: Caller,
    projectId: string,
    path: string,
    name: string,
    traceId?: Trace,
  ): EntryResult;
  copy(
    caller: Caller,
    projectId: string,
    path: string,
    destination: string | undefined,
    traceId?: Trace,
  ): EntryResult;
  move(
    caller: Caller,
    projectId: string,
    path: string,
    destination: string | undefined,
    traceId?: Trace,
  ): EntryResult;
  remove(
    caller: Caller,
    projectId: string,
    path: string,
    traceId?: Trace,
  ): Promise<Removed | Failure>;
  /** 下载：回文件的流和拼头要用的两样；看不见和不存在都是 Failure。 */
  download(caller: Caller, projectId: string, path: string): Promise<Download | Failure>;
  readText(
    caller: Caller,
    projectId: string,
    path: string,
  ): Promise<{ path: string; content: string } | Failure>;
  writeText(
    caller: Caller,
    projectId: string,
    path: string,
    content: string,
    traceId?: Trace,
  ): EntryResult;
  search(caller: Caller, projectId: string, query: string): Promise<EntryList | Failure>;
  /** 工程目录在服务器上的位置（规格 PD-04）：只有这一条带它；看不见回 Failure。 */
  location(caller: Caller, projectId: string): Promise<string | Failure>;
  probe(caller: Caller, projectId: string, path: string): Promise<{ size: number } | Failure>;
  begin(
    caller: Caller,
    projectId: string,
    input: { path: string; size: number; overwrite: boolean | undefined },
  ): Promise<BeginResult>;
  append(
    caller: Caller,
    projectId: string,
    uploadId: string,
    input: ChunkInput,
  ): Promise<ChunkResult>;
  finish(
    caller: Caller,
    projectId: string,
    uploadId: string,
    size: number | undefined,
    traceId?: Trace,
  ): Promise<FinishResult>;
  fail(
    caller: Caller,
    projectId: string,
    uploadId: string,
    error: string | undefined,
  ): Promise<{ upload: UploadRow } | Failure>;
  /** 清扫的定时器挂在它上面（启动序列调 sweepNow、start；测试拨表后调 sweepNow）。 */
  sweeper: Sweeper;
  /** 关停：只清定时器、等在跑的那一轮（至多 shutdownWaitMs），不改任何记录的状态。 */
  shutdown(): Promise<void>;
}

export function createProjectDocsService(ctx: ProjectDocsContext): ProjectDocsService {
  const locks = createUploadLocks();
  const sweeper = createSweeper({
    sweep: () => sweepRound(ctx),
    timers: ctx.deps.timers,
    intervalMs: ctx.deps.tuning.sweepIntervalMs,
    shutdownWaitMs: ctx.deps.tuning.shutdownWaitMs,
    log: ctx.deps.log,
  });
  return {
    list: (caller, projectId, path) => listEntries(ctx, caller, projectId, path),
    folders: (caller, projectId, path) => listFolders(ctx, caller, projectId, path),
    createDirectory: (caller, projectId, path, traceId) =>
      createDirectory(ctx, caller, projectId, path, traceId),
    createFile: (caller, projectId, path, traceId) =>
      createFile(ctx, caller, projectId, path, traceId),
    rename: (caller, projectId, path, name, traceId) =>
      renameEntry(ctx, caller, projectId, path, name, traceId),
    copy: (caller, projectId, path, destination, traceId) =>
      copyEntry(ctx, caller, projectId, path, destination, traceId),
    move: (caller, projectId, path, destination, traceId) =>
      moveEntry(ctx, caller, projectId, path, destination, traceId),
    remove: (caller, projectId, path, traceId) =>
      deleteEntry(ctx, caller, projectId, path, traceId),
    download: (caller, projectId, path) => openDownload(ctx, caller, projectId, path),
    readText: (caller, projectId, path) => readText(ctx, caller, projectId, path),
    writeText: (caller, projectId, path, content, traceId) =>
      writeText(ctx, caller, projectId, path, content, traceId),
    search: (caller, projectId, query) => searchEntries(ctx, caller, projectId, query),
    async location(caller, projectId) {
      // 建没建出来都回；总目录是启动时 resolve 过的（规格 PD-04、设计 10「给出位置」）。
      return (await visible(ctx, caller, projectId))
        ? join(ctx.deps.root, projectId)
        : PROJECT_NOT_FOUND;
    },
    probe: (caller, projectId, path) => probeUpload(ctx, caller, projectId, path),
    begin: (caller, projectId, input) => beginUpload(ctx, caller, projectId, input),
    append: (caller, projectId, uploadId, input) =>
      appendChunk(ctx, locks, caller, projectId, uploadId, input),
    finish: (caller, projectId, uploadId, size, traceId) =>
      finishUpload(ctx, locks, caller, projectId, uploadId, size, traceId),
    fail: (caller, projectId, uploadId, error) =>
      failUpload(ctx, locks, caller, projectId, uploadId, error),
    sweeper,
    shutdown: () => sweeper.shutdown(),
  };
}
