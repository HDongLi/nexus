import type { CurrentUser } from "@nexus/contracts";
import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import { createRealTimers, type Timers } from "@nexus/timers";
import { join } from "node:path";
import type { ZodType } from "zod";
import { payloadSchemas, type EntryKind } from "./events.ts";
import { mimeTypeOf } from "./mime.ts";
import { createProjectDocsRepo, type ProjectDocsRepo } from "./repo.ts";
import { normalizeEntryPath, normalizeRelativePath } from "./rules.ts";
import type { EntryShape } from "./schemas.ts";
import { sentences } from "./sentences.ts";

/**
 * 工程文档模块的共享形状：依赖、上下文、调参（设计 10「文件怎么分」的 shared.ts，2026-12-03 T-0091）。
 * 形状也放在这里，是为了让 service.ts 和各用例文件都不必回头引用对方（模块依赖必须无环）。
 * 环境变量零新增：只有总目录是应用层的配置（PROJECT_DOCS_ROOT），模块只认构造参数。
 */

/** 调用者：同工程、队列、发布模块的 Caller。组编号由访问闸在认证时放进请求上下文，处理函数组装。 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

export interface ProjectDocsLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  info?(info: Record<string, unknown>, message: string): void;
}

/** 上限和时长（规格「未确定」里的初值；设计 10「配置」）。都能从构造参数 tuning 替换——测试拨小靠这个。 */
export interface ProjectDocsTuning {
  /** 一片的上限，字节（规格 PD-18）。边缘模板 /api/ 段的 client_max_body_size 要盖住它。 */
  chunkMaxBytes: number;
  /** 读、写文本的上限，字节（规格 PD-34、PD-35）。 */
  textMaxBytes: number;
  /** 列目录至多回几项（规格 PD-38）。 */
  entryLimit: number;
  /** 搜索至多回几条（规格 PD-36）。 */
  searchLimit: number;
  /** 上传中的记录多久没动静算过期（规格 PD-39）。 */
  uploadIdleMs: number;
  /** 收场的记录留多久（规格 PD-40）。 */
  recordTtlMs: number;
  /** 清扫多久一轮（规格 PD-39）。 */
  sweepIntervalMs: number;
  /** 关停时等在跑的那一轮清扫多久（任务书 §11 条款 15）。 */
  shutdownWaitMs: number;
}

const HOUR = 60 * 60 * 1000;

export const DEFAULT_TUNING: Readonly<ProjectDocsTuning> = {
  chunkMaxBytes: 16 * 1024 * 1024,
  textMaxBytes: 1024 * 1024,
  entryLimit: 5000,
  searchLimit: 200,
  uploadIdleMs: 12 * HOUR,
  recordTtlMs: 24 * HOUR,
  sweepIntervalMs: 60 * 60 * 1000,
  shutdownWaitMs: 2_000,
};

/** 一个条目在盘上的样子（跟着链接看）。 */
export interface FsStat {
  kind: EntryKind;
  size: number;
  modifiedAt: Date;
}

/** 文件系统的直接子项：名字加 FsStat；link 是「它自己是链接」（种类和大小是跟着链接看到的）。 */
export interface FsChild extends FsStat {
  name: string;
  link: boolean;
}

export type Resolution =
  | {
      ok: true;
      /** 解析到底的绝对路径（符号链接解过）。 */
      absolute: string;
      /** 写的解析这一次建出来的目录，由上到下；没建就是空数组。读的解析没有这一项。 */
      created?: string[];
    }
  | { ok: false; reason: "missing" | "outside" | "not_dir" | "not_file" };

/** 按位置写的句柄：打开时已经截断过（replace）或建出来了，盘上字节数由调用方核对。 */
export interface WriteHandle {
  /** 打开那一刻盘上现有的字节数（截断之后是 0）；这个文件是不是这次打开建出来的。 */
  size: number;
  created: boolean;
  truncate(length: number): Promise<void>;
  write(chunk: Uint8Array, position: number): Promise<void>;
  close(): Promise<void>;
}

/**
 * 文件系统那一层的接口（设计 10「文件怎么分」的 fs-ops.ts；测试缝 files）：真实现只有一份代码，Windows 和 Linux 都走
 * Node 的 fs。集成测试把它换成「在某个操作上报带路径的错」的桩（规格 PD-04）。
 * 盘上的位置不进接口：绝对路径只在这一层和用例之间流转，用例交出去的只有相对路径。
 */
export interface Files {
  /** 工程目录的绝对路径。只是算出来，不建；总目录经过链接时它和解析之后的写法不同，别拿它和 resolve 回来的路径比。 */
  projectDir(projectId: string): string;
  /**
   * 读的解析（符号链接解析后再比，规格 PD-07）：链接解到底。工程目录还没建、路径不在回 missing；
   * 解出来不在工程目录之内回 outside；该是文件夹的那一段是文件回 not_dir。空串是工程目录本身。
   */
  resolveRead(projectId: string, relative: string): Promise<Resolution>;
  /**
   * 写的解析：一段一段往下走，不存在的段 mkdir 递归建出来（父目录不在一并建出来，规格 PD-16），不顺着链接建到外面去。
   * 空串是工程目录本身：第一次有人往里写时它就在这一步被建出来（规格 PD-06）。
   * leaf 说最后一段是什么：文件（追加一片、写文本）时它自己不建，留给调用方；文件夹（复制、移动的目标）时一并建。
   */
  resolveWrite(
    projectId: string,
    relative: string,
    leaf: "file" | "directory",
  ): Promise<Resolution>;
  stat(absolute: string): Promise<FsStat | undefined>;
  /** 直接子项，名字排序交给调用方；目录不在抛 ENOENT。 */
  children(absolute: string): Promise<FsChild[]>;
  /** 这个文件夹里有没有子文件夹。 */
  hasChildFolder(absolute: string): Promise<boolean>;
  /** 这个位置上有没有东西：链接本身也算有，不跟着走。 */
  exists(absolute: string): Promise<boolean>;
  mkdir(absolute: string): Promise<"created" | "exists">;
  /** 独占建一个 0 字节的文件。 */
  createFile(absolute: string): Promise<"created" | "exists">;
  rename(from: string, to: string): Promise<void>;
  /** 文件复制内容，文件夹整棵复制；目标已存在就报错（不盖）。 */
  copy(from: string, to: string): Promise<void>;
  /** 数一数再删（lstat，不跟着链接走：链接本身删掉，不碰它指向的）。 */
  remove(absolute: string): Promise<{ kind: EntryKind; files: number; bytes: number }>;
  /** 从 absolute 的**上一级**起，空的文件夹一路 rmdir 到 stopBefore（不含）为止；哪一级不空就停，不在也停。stopBefore 解析到底再比。 */
  pruneEmptyDirs(absolute: string, stopBefore: string): Promise<void>;
  /**
   * 只收列出来的这些目录（写的解析的 created），自下而上；哪一级不空就停。一片被拒时用：盘上回到请求之前的样子，
   * 别人先建好的空文件夹不在名单里，不会被收走（规格 PD-06「第一次往里写时才建」）。
   */
  removeEmptyDirs(dirs: readonly string[]): Promise<void>;
  /** 打开一个文件按位置写：没有就建出来；replace 是截断重写。 */
  openForWrite(absolute: string, options: { replace: boolean }): Promise<WriteHandle>;
  /** 一片超限、这次打开才建出来的空文件：删掉它，盘上回到打开之前的样子（规格 PD-18 的「一个字节都不多」）。 */
  discard(absolute: string): Promise<void>;
  readFile(absolute: string): Promise<Uint8Array>;
  writeFile(absolute: string, content: string): Promise<void>;
  /** 从头到 length 字节为止的读流，一块至多 64 KiB。 */
  stream(absolute: string, length: number): ReadableStream<Uint8Array>;
}

export interface ProjectDocsDeps {
  db: Db;
  repo?: ProjectDocsRepo;
  eventLog: Pick<EventLog, "emit">;
  /** 看不看得见一个工程（规格 G-32、PD-42）。工程模块的 service.canSee 由组合根接进来；测试换桩。管理员全量由判据自己认。 */
  canSeeProject(caller: Caller, projectId: string): Promise<boolean>;
  /** 配置项 PROJECT_DOCS_ROOT，启动时已经 resolve 过、建出来。 */
  root: string;
  files?: Files;
  /** 定时器（清扫）。缺省真 setTimeout（unref）；测试换成拨表就着的假队列。 */
  timers?: Timers;
  log?: ProjectDocsLog;
  /** 当前时间。由应用或测试传入，模块不直接读系统时钟。 */
  now?: () => Date;
  tuning?: Partial<ProjectDocsTuning>;
}

export interface ResolvedProjectDocsDeps extends ProjectDocsDeps {
  repo: ProjectDocsRepo;
  files: Files;
  timers: Timers;
  log: ProjectDocsLog;
  now: () => Date;
  tuning: ProjectDocsTuning;
}

export interface ProjectDocsContext {
  deps: ResolvedProjectDocsDeps;
  now(): Date;
  /** 发一条事件，和同一个事务里的业务写入一起成、一起败（规格 PD-45）。payload 先过 events.ts 的形状：多一个键当场抛（PD-44）。 */
  emit(
    tx: Tx,
    type: string,
    subject: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<EventRecord>;
  /** 一步失败了：底层原因连同请求号、工程编号写进日志（规格 PD-04）。原文不回给调用方。 */
  report(
    step: string,
    ids: { requestId?: string | undefined; projectId?: string | undefined },
    err: unknown,
  ): void;
}

/** 用例没成时的结局，处理函数翻成回应（reply.ts）。成功的结果各用例自己定形状，都不带 error 这个键。 */
export type Failure =
  | { error: "not_found"; message: string }
  | { error: "path_invalid"; message: string }
  | { error: "conflict"; message: string }
  | { error: "too_large"; limitBytes: number }
  | { error: "not_text" }
  | { error: "upload_not_found" }
  | { error: "offset_mismatch"; size: number }
  | { error: "size_mismatch"; size: number; declared: number }
  /** 400 invalid_request：请求本身不对（比如追加的一片没发完就断了），形状校验管不到的那几种。 */
  | { error: "bad_request"; message: string };

export const isFailure = (result: unknown): result is Failure =>
  typeof result === "object" && result !== null && "error" in result;

/** 看不见工程：和编号不存在同一句、同一个码（规格 PD-03）。 */
export const PROJECT_NOT_FOUND: Failure = {
  error: "not_found",
  message: sentences.projectNotFound,
};
/** 路径合规则但盘上没有（含工程目录还没建出来）。 */
export const ENTRY_NOT_FOUND: Failure = { error: "not_found", message: sentences.entryNotFound };

export async function visible(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
): Promise<boolean> {
  return ctx.deps.canSeeProject(caller, projectId);
}

/** 解析不到时怎么回：盘上没有是 404，越出和「那一段是另一种东西」是 400（规格 PD-07）。 */
export function missOf(reason: "missing" | "outside" | "not_dir" | "not_file"): Failure {
  if (reason === "missing") return ENTRY_NOT_FOUND;
  const message =
    reason === "outside"
      ? sentences.pathInvalid.outside
      : reason === "not_file"
        ? sentences.pathInvalid.notFile
        : sentences.pathInvalid.notFolder;
  return { error: "path_invalid", message };
}

/** 接口上的一条目（规格的 Entry 七键）：path 是相对路径，name 是最后一段。 */
export function toEntry(relative: string, stat: FsStat, hasChildren: boolean): EntryShape {
  const cut = relative.lastIndexOf("/");
  const name = cut < 0 ? relative : relative.slice(cut + 1);
  return {
    path: relative,
    name,
    kind: stat.kind,
    size: stat.kind === "file" ? stat.size : 0,
    modifiedAt: stat.modifiedAt.toISOString(),
    mimeType: stat.kind === "file" ? mimeTypeOf(name) : "",
    hasChildren: stat.kind === "directory" && hasChildren,
  };
}

/** 一个已在盘上的条目：绝对路径只在这里和用例之间流转，交出去的只有 relative。 */
export interface Located {
  absolute: string;
  relative: string;
  stat: FsStat;
}

/** 相对路径过 PD-07（读的规则）：不合规则回 Failure，空串也不行（空串只在调它之前被读作文档根的场合合法）。 */
export function relativeOr(raw: string): string | Failure {
  const rule = normalizeRelativePath(raw);
  return rule.ok ? rule.path : { error: "path_invalid", message: sentences.pathInvalid.relative };
}

/**
 * 读的操作共用的「找到它」：路径墙 → 解析到工程目录之内（链接解到底）→ stat。
 * 想要文件夹却是个文件（或反过来）也是 400（规格 PD-25、PD-33、PD-34）。盘上的位置不出这个函数的调用方。
 */
export async function locate(
  ctx: ProjectDocsContext,
  projectId: string,
  relative: string,
  options: { kind?: EntryKind | undefined } = {},
): Promise<Located | Failure> {
  const resolved = await ctx.deps.files.resolveRead(projectId, relative);
  if (!resolved.ok) return missOf(resolved.reason);
  const stat = await ctx.deps.files.stat(resolved.absolute);
  if (stat === undefined) return ENTRY_NOT_FOUND;
  if (options.kind !== undefined && stat.kind !== options.kind) {
    return {
      error: "path_invalid",
      message:
        options.kind === "directory" ? sentences.pathInvalid.isFile : sentences.pathInvalid.notFile,
    };
  }
  return { absolute: resolved.absolute, relative, stat };
}

/** 一个文件夹的直接子项变成条目：文件夹的 hasChildren 只对回出来的那几个读一次它的子项（规格 PD-25）。 */
export async function childEntry(
  ctx: ProjectDocsContext,
  folder: { absolute: string; relative: string },
  child: FsChild,
): Promise<EntryShape> {
  const relative = folder.relative === "" ? child.name : `${folder.relative}/${child.name}`;
  const hasChildren =
    child.kind === "directory" &&
    (await ctx.deps.files.hasChildFolder(join(folder.absolute, child.name)));
  return toEntry(relative, child, hasChildren);
}

/** 要落到盘上的条目的路径：整条过 PD-07，最后一段过 PD-08（去掉首尾空白之后的值存下去）。 */
export function entryPathOr(raw: string): string | Failure {
  const base = normalizeRelativePath(raw);
  if (!base.ok) return { error: "path_invalid", message: sentences.pathInvalid.relative };
  const entry = normalizeEntryPath(base.path);
  return entry.ok ? entry.path : { error: "path_invalid", message: sentences.pathInvalid.name };
}

/** 一条相对路径的最后一段和它的上一级：`归档/报.pdf` → `归档` 和 `报.pdf`。 */
export function splitPath(relative: string): { parent: string; name: string } {
  const cut = relative.lastIndexOf("/");
  return cut < 0
    ? { parent: "", name: relative }
    : { parent: relative.slice(0, cut), name: relative.slice(cut + 1) };
}

export function resolveProjectDocsDeps(
  deps: ProjectDocsDeps,
  realFiles: Files,
): ResolvedProjectDocsDeps {
  return {
    ...deps,
    repo: deps.repo ?? createProjectDocsRepo(),
    files: deps.files ?? realFiles,
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    tuning: { ...DEFAULT_TUNING, ...deps.tuning },
  };
}

/** 发事件之前先过形状（工程、队列、发布模块同款）：登记了的就一个键都不许多（规格 PD-44 的那道闸）。 */
const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

export function createProjectDocsContext(deps: ResolvedProjectDocsDeps): ProjectDocsContext {
  return {
    deps,
    now: deps.now,
    // 写成 async：形状不对时拒绝，而不是同步抛。调用方一律 await，两种写法到了那里都一样。
    async emit(tx, type, subject, payload, traceId) {
      const schema = PAYLOAD_SCHEMAS[type];
      if (schema !== undefined && !schema.safeParse(payload).success) {
        throw new Error(
          `事件 ${type} 的 payload 不合形状：${JSON.stringify(Object.keys(payload as object))}`,
        );
      }
      return deps.eventLog.emit(
        {
          type,
          source: "project-docs",
          subject,
          payload,
          occurredAt: deps.now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
    report(step, ids, err) {
      deps.log.error({ ...ids, step, err }, "工程文档的这一步没有成");
    },
  };
}
