import { ExecutorError, type CommandResult } from "@nexus/servers";
import type { BindingShape } from "@nexus/deploy";
import { dataRootOf } from "@nexus/deploy";
import { readDataDeclaration, type ReadDataDeclaration } from "./declaration.ts";
import { MEASURE_SCRIPT, remoteCommand } from "./remote.ts";
import type { LocationWrite } from "./repo.ts";
import { DECLARATION_REASONS, MEASURE_PROBLEMS, PATH_REASONS, problemOf } from "./sentences.ts";
import type { DataMapContext, Round } from "./shared.ts";
import {
  looksLikeDatabase,
  type DataPath,
  type DataStateShape,
  type DeclarationShape,
  type SidecarShape,
  type SidecarsShape,
} from "./schemas.ts";

/**
 * 测量轮的一台服务器（规格 DM-31 到 DM-35；设计 13「一台服务器的步骤」，2026-12-04 T-0097）：
 * ① 取连接档案和应用根目录——没配钥匙、没配档案、没配根目录，各一句人话写进这台服务器上每个落点的 problem，不碰执行器；
 * ② 对每个落点读发成那个提交里的数据声明（本轮里按「工程加提交」只读一次，缓存在调用方给的 Map 里）；
 * ③ 一条 MEASURE_SCRIPT 问完这台服务器上所有这样的绑定（每台服务器至多开一次执行器）；
 * ④ 解析十三格的行：组号、条号读得出而格数不对的那一行按那条 unreadable，不丢整台；组号都读不出的行丢弃并记日志；
 * ⑤ 一个事务写这台服务器上每个落点的一行。执行器拒绝时只写 problem，不动上一轮的 paths 和 measured_at（规格 DM-35）。
 * 一条出错只影响这一处（规格 DM-31）：这里抛出去的由 rounds.ts 兜住、记日志，别的服务器照常。
 */

/** 十三格里的一行（规格 DM-32、DM-34）。 */
export interface MeasureLine {
  group: number;
  index: number;
  state: "present" | "missing" | "unreadable";
  isDir: boolean;
  /** 字节数；目录和没量到是 null。 */
  size: number | null;
  /** 纪元秒；没量到是 null。 */
  mtime: number | null;
  wal: SidecarShape | null;
  shm: SidecarShape | null;
  journal: SidecarShape | null;
  reason: "" | "permission" | "other";
}

const FIELD_COUNT = 13;
const isDigits = (value: string | undefined): boolean => /^\d+$/.test(value ?? "");
const nonNegative = (value: string | undefined): number | null => {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

function sidecar(size: string | undefined, mtime: string | undefined): SidecarShape | null {
  const bytes = nonNegative(size);
  const seconds = nonNegative(mtime);
  return bytes === null || seconds === null ? null : { size: bytes, modifiedAt: iso(seconds) };
}

const iso = (epochSeconds: number): string => new Date(epochSeconds * 1000).toISOString();

const UNMEASURABLE: MeasureLine = {
  group: -1,
  index: -1,
  state: "unreadable",
  isDir: false,
  size: null,
  mtime: null,
  wal: null,
  shm: null,
  journal: null,
  reason: "other",
};

/** 一行读出来的三种结局：完整的一行；只认得组号和条号（格数不对、哪一格读不懂——按那条 unreadable）；组号都读不出。 */
export type ParsedLine = MeasureLine | { group: number; index: number; broken: true } | undefined;

/**
 * 十三格的一行怎么读（纯函数，单元测试表驱动）。空行、组号或条号不是数字的回 undefined；
 * 格数不是十三、状态不是三值之一、present 行的时刻读不出：回只认得组号和条号的那一种。
 */
export function parseMeasureLine(line: string): ParsedLine {
  const parts = line.split("\t");
  const [
    group,
    index,
    state,
    isDir,
    size,
    mtime,
    walSize,
    walMtime,
    shmSize,
    shmMtime,
    journalSize,
    journalMtime,
    reason,
  ] = parts;
  if (!isDigits(group) || !isDigits(index)) return undefined;
  const where = { group: Number(group), index: Number(index) };
  const broken: ParsedLine = { ...where, broken: true };
  if (
    parts.length !== FIELD_COUNT ||
    (state !== "present" && state !== "missing" && state !== "unreadable")
  ) {
    return broken;
  }
  if (state !== "present") {
    return {
      ...where,
      state,
      isDir: false,
      size: null,
      mtime: null,
      wal: null,
      shm: null,
      journal: null,
      reason: state === "unreadable" ? (reason === "permission" ? "permission" : "other") : "",
    };
  }
  const seconds = nonNegative(mtime);
  if (seconds === null) return broken;
  return {
    ...where,
    state: "present",
    // 实际是什么就报什么，和声明不一样时照实报（规格 DM-32）。
    isDir: isDir === "dir",
    size: isDir === "dir" ? null : nonNegative(size),
    mtime: seconds,
    wal: sidecar(walSize, walMtime),
    shm: sidecar(shmSize, shmMtime),
    journal: sidecar(journalSize, journalMtime),
    reason: "",
  };
}

/** 一行在表里的键：组号在前、条号在后。 */
const keyOf = (group: number, index: number): string => `${String(group)}:${String(index)}`;

/**
 * 整段输出怎么读：按「组号:条号」归档。只认得组号和条号的那行按 unreadable（other）记；组号都读不出的丢弃、
 * 交给 onDropped 记日志（规格 DM-06：原文只进日志）。
 */
export function parseMeasureOutput(
  stdout: string,
  onDropped: (line: string) => void,
): Map<string, MeasureLine> {
  const lines = new Map<string, MeasureLine>();
  for (const raw of stdout.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const parsed = parseMeasureLine(line);
    if (parsed === undefined) {
      onDropped(raw);
      continue;
    }
    lines.set(
      keyOf(parsed.group, parsed.index),
      "broken" in parsed ? { ...UNMEASURABLE, group: parsed.group, index: parsed.index } : parsed,
    );
  }
  return lines;
}

const stateOf = (
  declared: DataPath,
  state: "missing" | "unreadable",
  sidecars: SidecarsShape | null,
  reason: string,
): DataStateShape => ({
  path: declared.path,
  kind: declared.kind,
  state,
  isDir: false,
  size: null,
  modifiedAt: "",
  sidecars,
  reason,
});

/**
 * 声明的每条路径对上它那一行，拼成 DataState（规格的八个键）。sidecars 给不给只看路径的名字（规格 DM-32）。
 * 没有行、行坏了都是 unreadable（「量不到」，不是「不存在」，规格 DM-34）。
 */
export function toDataStates(
  paths: readonly DataPath[],
  lines: ReadonlyMap<string, MeasureLine>,
  group: number,
): DataStateShape[] {
  return paths.map((declared, index) => {
    const line = lines.get(keyOf(group, index));
    const sidecars: SidecarsShape | null = looksLikeDatabase(declared.path)
      ? { wal: line?.wal ?? null, shm: line?.shm ?? null, journal: line?.journal ?? null }
      : null;
    if (line === undefined)
      return stateOf(declared, "unreadable", sidecars, PATH_REASONS.unanswered);
    if (line.state === "present") {
      return {
        path: declared.path,
        kind: declared.kind,
        state: "present",
        isDir: line.isDir,
        size: line.size,
        modifiedAt: line.mtime === null ? "" : iso(line.mtime),
        sidecars,
        reason: "",
      };
    }
    return stateOf(
      declared,
      line.state,
      sidecars,
      line.state === "unreadable" ? PATH_REASONS[line.reason === "" ? "other" : line.reason] : "",
    );
  });
}

/** 本轮里读过的声明，按「工程加提交」缓存：同一轮里同一个提交只读一次。 */
export type DeclarationCache = Map<string, Promise<ReadDataDeclaration>>;

function declarationFor(
  ctx: DataMapContext,
  cache: DeclarationCache,
  binding: BindingShape,
): Promise<ReadDataDeclaration> {
  const key = `${binding.projectId}:${binding.deployedCommit}`;
  let reading = cache.get(key);
  if (reading === undefined) {
    reading = readDataDeclaration(
      ctx.deps.git,
      ctx.deps.repoPathOf(binding.projectId),
      binding.deployedCommit,
      (err) => ctx.deps.log.warn({ err, projectId: binding.projectId }, "读数据声明没有成"),
      { pathsMax: ctx.deps.tuning.pathsMax },
    );
    cache.set(key, reading);
  }
  return reading;
}

/** 一处落点的声明（规格 Declaration 的四个键）：没读到的那几种 source 没有路径。 */
export function declarationOf(binding: BindingShape, read: ReadDataDeclaration): DeclarationShape {
  return {
    source: read.source,
    commit: binding.deployedCommit,
    paths: read.source === "deployed" ? read.paths : [],
    reason: DECLARATION_REASONS[read.source],
  };
}

/** 这台服务器配不配得上：连接档案和应用根目录都齐、数据根目录拼得出，回 appRoot；配不上回一句人话。 */
export function setupProblem(
  executorConfigured: boolean,
  connection: { host: string } | undefined,
  appRoot: string | undefined,
  projectId: string,
): { appRoot: string } | { problem: string } {
  if (!executorConfigured) return { problem: MEASURE_PROBLEMS.noKey };
  if (connection === undefined) return { problem: MEASURE_PROBLEMS.noConnection };
  if (appRoot === undefined || appRoot === "") return { problem: MEASURE_PROBLEMS.noAppRoot };
  try {
    dataRootOf(appRoot, projectId);
    return { appRoot };
  } catch {
    return { problem: MEASURE_PROBLEMS.badAppRoot };
  }
}

/** 写进日志的执行器报错不带 command（那是远端命令的全部参数、服务器上的路径，规格 DM-06）：只带 kind、退出码、原始报错。 */
export function loggableError(
  err: ExecutorError,
  trace: { roundId: string; serverId: string },
): Record<string, unknown> {
  return { ...trace, kind: err.kind, exitCode: err.exitCode, stderr: err.stderr };
}

/** 只写 problem 的那几种结局（没配钥匙、没档案、没根目录、执行器拒绝、输出读不懂）：这台服务器上每个落点一行。 */
async function recordProblems(
  ctx: DataMapContext,
  writes: readonly LocationWrite[],
): Promise<void> {
  await ctx.deps.db.transaction((tx) => ctx.deps.repo.recordMeasured(tx, writes, ctx.now()));
}

/**
 * 量一台服务器：发成过的绑定一条命令问完，一个事务写每个落点的一行。被中止（关停中途）什么都不写。
 * 每条绑定在这里都发成过（deployedCommit 不是空串）：调用方（rounds.ts）先滤过。
 */
export async function measureServer(
  ctx: DataMapContext,
  round: Round,
  serverId: string,
  bindings: readonly BindingShape[],
  cache: DeclarationCache,
): Promise<void> {
  const facts = await ctx.deps.servers.factsOf(serverId);
  const connection = await ctx.deps.servers.connectionOf(serverId);
  // 声明先读（git，本地）：它是从发成的提交来的，不从服务器来——没配钥匙、连不上时也如实写。
  const reads = await Promise.all(bindings.map((binding) => declarationFor(ctx, cache, binding)));
  const declarations = bindings.map((binding, index) =>
    declarationOf(binding, reads[index] as ReadDataDeclaration),
  );
  const base = bindings.map((binding, index) => ({
    bindingId: binding.id,
    projectId: binding.projectId,
    serverId,
    deployedCommit: binding.deployedCommit,
    declaration: declarations[index] as DeclarationShape,
    problem: "",
  }));
  const setup = setupProblem(
    ctx.deps.executor.configured,
    connection,
    facts?.appRoot,
    (bindings[0] as BindingShape).projectId,
  );
  if ("problem" in setup) {
    await recordProblems(
      ctx,
      base.map((write) => ({ ...write, problem: setup.problem })),
    );
    return;
  }
  const appRoot = setup.appRoot;
  // 只有声明读到且至少一条路径的落点进命令：missing、invalid、unreadable 的没有路径可问，但命令成了 measured_at 照样更新。
  const asked = bindings
    .map((binding, index) => {
      const read = reads[index] as ReadDataDeclaration;
      return { binding, paths: read.source === "deployed" ? read.paths : [] };
    })
    .filter((entry) => entry.paths.length > 0);
  const args: string[] = [];
  for (const entry of asked) {
    args.push(dataRootOf(appRoot, entry.binding.projectId), String(entry.paths.length));
    for (const declared of entry.paths) args.push(declared.kind, declared.path);
  }
  const timeoutMs = ctx.deps.tuning.measureTimeoutMs;
  let result: CommandResult;
  try {
    result = await ctx.deps.executor.run(
      connection as NonNullable<typeof connection>,
      remoteCommand(MEASURE_SCRIPT, ...args),
      { timeoutMs, signal: round.signal, traceId: round.roundId },
    );
  } catch (err) {
    if (round.signal.aborted) return;
    if (!(err instanceof ExecutorError)) throw err;
    ctx.deps.log.warn(
      loggableError(err, { roundId: round.roundId, serverId }),
      "量文件的命令没有跑成",
    );
    await recordProblems(
      ctx,
      base.map((write) => ({ ...write, problem: problemOf(err, timeoutMs) })),
    );
    return;
  }
  if (round.signal.aborted) return;
  ctx.record({ roundId: round.roundId }, { serverId }, result, false);
  const parsed = parseMeasureOutput(result.stdout, (line) =>
    ctx.deps.log.warn(
      { roundId: round.roundId, serverId, line },
      "量文件的命令回了一行读不懂的结果",
    ),
  );
  if (asked.length > 0 && parsed.size === 0) {
    await recordProblems(
      ctx,
      base.map((write) => ({ ...write, problem: MEASURE_PROBLEMS.unreadableOutput })),
    );
    return;
  }
  const at = ctx.now();
  await ctx.deps.db.transaction((tx) =>
    ctx.deps.repo.recordMeasured(
      tx,
      base.map((write) => {
        const askedIndex = asked.findIndex((entry) => entry.binding.id === write.bindingId);
        const paths =
          askedIndex < 0 ? [] : toDataStates(asked[askedIndex]?.paths ?? [], parsed, askedIndex);
        return { ...write, measured: { paths, measuredAt: at } };
      }),
      at,
    ),
  );
}
