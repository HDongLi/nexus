import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DataJobsRepo, SessionRepo } from "./repo.ts";
import type { SessionRow } from "./schema.ts";
import {
  abort,
  append,
  begin,
  drainOversizeTail,
  OVERSIZE_DRAIN_HEADROOM,
  OVERSIZE_DRAIN_TIMEOUT_MS,
  probe,
} from "./sessions.ts";
import {
  createDataJobsContext,
  resolveDataJobsDeps,
  type Caller,
  type DataJobsContext,
  type DataJobsDeps,
} from "./shared.ts";
import { ensureStagingRoots, sessionDataFile } from "./staging.ts";

/**
 * 分片会话超上限排尾的有界超时与互斥锁释放（2026-12-06 T-0112 审查）。
 * 用内存会话表和临时目录直接测 sessions.ts：确定性、毫秒级完成、不依赖数据库。
 */

interface TrackedStreamOptions {
  /** 吐出第 stallAfter 块后挂起下一次 pull；不给 gate 则永久挂起（模拟对端卡死）。 */
  stallAfter?: number;
  /** 挂起的那一次 pull 真正被调用时触发，用来无竞态地确认已进入锁外排尾阶段。 */
  onStall?: () => void;
  /** 给一个外部可放行的 Promise，放行后继续吐剩余块并自然结束。 */
  releaseStall?: Promise<void>;
  /** 吐出第 failAfter 块后下一次 pull 报错（模拟对端中途断连）。 */
  failAfter?: number;
}

function trackedStream(chunks: readonly Uint8Array[], opts: TrackedStreamOptions = {}) {
  let index = 0;
  let readBytes = 0;
  let canceled = false;
  let finished = false;
  let stalledOnce = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): Promise<void> | undefined {
        if (opts.failAfter !== undefined && index >= opts.failAfter) {
          controller.error(new Error("模拟客户端断连"));
          return undefined;
        }
        if (opts.stallAfter !== undefined && index >= opts.stallAfter && !stalledOnce) {
          stalledOnce = true;
          opts.onStall?.();
          if (opts.releaseStall === undefined) {
            return new Promise<void>(() => undefined);
          }
          return opts.releaseStall.then(() => {
            if (canceled) return;
            if (index >= chunks.length) {
              finished = true;
              controller.close();
              return;
            }
            const next = chunks[index];
            index += 1;
            if (next !== undefined) {
              readBytes += next.byteLength;
              controller.enqueue(next);
            }
          });
        }
        if (index >= chunks.length) {
          finished = true;
          controller.close();
          return undefined;
        }
        const next = chunks[index];
        index += 1;
        if (next !== undefined) {
          readBytes += next.byteLength;
          controller.enqueue(next);
        }
        return undefined;
      },
      cancel() {
        canceled = true;
      },
    },
    // highWaterMark: 0 避免构造时预拉第一块，精确验证交接与截断时的真实读取量。
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
  return {
    stream,
    stats: () => ({ readBytes, canceled, finished }),
  };
}

function makeMemoryRepo(): DataJobsRepo {
  const rows = new Map<string, SessionRow>();
  const sessions: SessionRepo = {
    async insertSession(_ex, row) {
      const inserted: SessionRow = {
        ...row,
        createdById: row.createdById ?? null,
        declaredBytes: row.declaredBytes ?? 0,
      };
      rows.set(row.id, inserted);
      return { ...inserted };
    },
    async sessionById(_ex, id) {
      const found = rows.get(id);
      return found === undefined ? undefined : { ...found };
    },
    async touchSession(_ex, id, at) {
      const found = rows.get(id);
      if (found !== undefined) found.lastActiveAt = at;
    },
    async deleteSession(_ex, id) {
      return rows.delete(id);
    },
    async listSessionsIdleSince(_ex, cutoff) {
      return [...rows.values()].filter((row) => row.lastActiveAt <= cutoff);
    },
  };
  return sessions as unknown as DataJobsRepo;
}

const CALLER: Caller = { id: "user-1", isAdmin: false, groupIds: [] };
const PROJECT_ID = "1f0e0d0c-0b0a-4908-8706-050403020101";
const CHUNK_MAX = 1024;

let stagingRoot: string;
let ctx: DataJobsContext;

beforeAll(async () => {
  stagingRoot = await mkdtemp(join(tmpdir(), "nexus-data-jobs-sessions-"));
  await ensureStagingRoots(stagingRoot);
  const refuse = async (): Promise<never> => {
    throw new Error("这道单元测试不该碰执行器或事件库");
  };
  const deps = resolveDataJobsDeps({
    db: { transaction: refuse },
    repo: makeMemoryRepo(),
    eventLog: { emit: refuse },
    canSeeProject: async () => true,
    bySlug: async () => undefined,
    visibleProjects: async () => [],
    deployedTarget: async () => undefined,
    servers: { connectionOf: async () => undefined, factsOf: async () => undefined },
    executor: { configured: true, run: refuse, upload: refuse, download: refuse },
    stagingRoot,
    now: () => new Date(1_700_000_000_000),
    tuning: { chunkMaxBytes: CHUNK_MAX },
  } as unknown as DataJobsDeps);
  ctx = createDataJobsContext(deps);
});

afterAll(async () => {
  await rm(stagingRoot, { recursive: true, force: true });
});

describe("drainOversizeTail（2026-12-06 T-0112 审查）", () => {
  it("缺省常量：1 MiB 余量、5 秒超时", () => {
    expect(OVERSIZE_DRAIN_HEADROOM).toBe(1024 * 1024);
    expect(OVERSIZE_DRAIN_TIMEOUT_MS).toBe(5_000);
  });

  it("在 drainCap 内把活跃 reader 读到流尾并释放锁，不取消流", async () => {
    const { stream, stats } = trackedStream([new Uint8Array(500), new Uint8Array(400)]);
    const reader = stream.getReader();
    const outcome = await drainOversizeTail(reader, 1100, 2048, 1_000);
    expect(outcome).toEqual({ drained: true, bytes: 2000, stoppedBy: "eof" });
    expect(stats()).toEqual({ readBytes: 900, canceled: false, finished: true });
    expect(stream.locked).toBe(false);
  });

  it("锁内已读字节就已越过 drainCap 时立即取消流且不再拉取", async () => {
    const { stream, stats } = trackedStream([new Uint8Array(512)]);
    const reader = stream.getReader();
    const outcome = await drainOversizeTail(reader, 2049, 2048, 1_000);
    expect(outcome).toEqual({ drained: false, bytes: 2049, stoppedBy: "max_bytes" });
    expect(stats()).toEqual({ readBytes: 0, canceled: true, finished: false });
    expect(stream.locked).toBe(false);
  });

  it("排尾中途越过 drainCap 时立即取消流并停止", async () => {
    const { stream, stats } = trackedStream([
      new Uint8Array(600),
      new Uint8Array(600),
      new Uint8Array(600),
    ]);
    const reader = stream.getReader();
    const outcome = await drainOversizeTail(reader, 1100, 2048, 1_000);
    expect(outcome).toEqual({ drained: false, bytes: 2300, stoppedBy: "max_bytes" });
    expect(stats()).toEqual({ readBytes: 1200, canceled: true, finished: false });
    expect(stream.locked).toBe(false);
  });

  it("排尾期间对端卡死超过 timeoutMs 即取消流并收场", async () => {
    const { stream, stats } = trackedStream([new Uint8Array(64)], { stallAfter: 1 });
    const reader = stream.getReader();
    const started = performance.now();
    const outcome = await drainOversizeTail(reader, 1025, 4096, 60);
    expect(outcome).toEqual({ drained: false, bytes: 1089, stoppedBy: "timeout" });
    expect(performance.now() - started).toBeLessThan(500);
    expect(stats().canceled).toBe(true);
  });

  it("排尾途中流报错时不抛出，返回 stoppedBy: error", async () => {
    const { stream } = trackedStream([new Uint8Array(64)], { failAfter: 1 });
    const reader = stream.getReader();
    const outcome = await drainOversizeTail(reader, 1025, 4096, 1_000);
    expect(outcome).toEqual({ drained: false, bytes: 1089, stoppedBy: "error" });
    expect(stream.locked).toBe(false);
  });
});

describe("sessions.append 超上限交接排尾与释放会话锁（2026-12-06 T-0112 审查）", () => {
  it("超上限但在余量内：从锁内交接活跃 reader 到锁外时绝不提前取消流，读到 EOF 后回 too_large 且盘上 0 字节", async () => {
    const sid = await begin(ctx, CALLER, {
      projectId: PROJECT_ID,
      filename: "within-cap.bin",
      declaredBytes: 0,
    });
    const { stream, stats } = trackedStream([
      new Uint8Array(600).fill(0x41),
      new Uint8Array(500).fill(0x42),
      new Uint8Array(300).fill(0x43),
    ]);
    const result = await append(ctx, CALLER, sid, 0, stream, {
      headroomBytes: 1024,
      timeoutMs: 1_000,
    });
    expect(result).toEqual({ kind: "too_large" });
    expect(stats()).toEqual({ readBytes: 1400, canceled: false, finished: true });
    expect(await probe(ctx, CALLER, sid)).toBe(0);
    await abort(ctx, CALLER, sid);
  });

  it("超上限且超过 drainCap：在上限处取消流并停止，回 too_large 且盘上 0 字节", async () => {
    const sid = await begin(ctx, CALLER, {
      projectId: PROJECT_ID,
      filename: "over-cap.bin",
      declaredBytes: 0,
    });
    const { stream, stats } = trackedStream([
      new Uint8Array(CHUNK_MAX + 1).fill(0x41),
      new Uint8Array(600).fill(0x42),
      new Uint8Array(600).fill(0x43),
      new Uint8Array(600).fill(0x44),
    ]);
    const result = await append(ctx, CALLER, sid, 0, stream, {
      headroomBytes: 1024,
      timeoutMs: 1_000,
    });
    expect(result).toEqual({ kind: "too_large" });
    // CHUNK_MAX(1024) + 1 + 600 + 600 = 2225 > drainCap(2048)，第四块不应被拉取。
    expect(stats()).toEqual({ readBytes: 2225, canceled: true, finished: false });
    expect(await probe(ctx, CALLER, sid)).toBe(0);
    await abort(ctx, CALLER, sid);
  });

  it("排尾等待期间已释放 exclusive(sid)：并发 probe 与同一会话的合法 append 立即完成，不被排尾阻塞", async () => {
    const sid = await begin(ctx, CALLER, {
      projectId: PROJECT_ID,
      filename: "mutex-release.bin",
      declaredBytes: 0,
    });
    let markTailEntered!: () => void;
    const tailEntered = new Promise<void>((resolve) => {
      markTailEntered = resolve;
    });
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    const { stream, stats } = trackedStream(
      [new Uint8Array(CHUNK_MAX + 1).fill(0x41), new Uint8Array(16).fill(0x42)],
      {
        stallAfter: 1,
        onStall: markTailEntered,
        releaseStall: tailGate,
      },
    );

    let oversizeSettled = false;
    const oversizePromise = append(ctx, CALLER, sid, 0, stream, {
      headroomBytes: 1024,
      timeoutMs: 5_000,
    }).finally(() => {
      oversizeSettled = true;
    });

    // 等到超上限分支已切出锁外并拉取尾块。
    await tailEntered;
    expect(oversizeSettled).toBe(false);

    // 1. 并发 probe 立即可用且盘上仍是 0 字节（DJ-16）。
    expect(await probe(ctx, CALLER, sid)).toBe(0);

    // 2. 并发合法 append（需要拿到同一 sid 的 exclusive 锁）也能立即落盘，证明互斥链已释放。
    const validBody = trackedStream([new TextEncoder().encode("hello")]).stream;
    expect(await append(ctx, CALLER, sid, 0, validBody)).toEqual({ kind: "ok", size: 5 });
    expect(oversizeSettled).toBe(false);

    // 放行尾流，超限请求收尾返回 too_large，不影响刚落盘的 5 字节。
    releaseTail();
    expect(await oversizePromise).toEqual({ kind: "too_large" });
    expect(stats()).toEqual({ readBytes: CHUNK_MAX + 17, canceled: false, finished: true });
    expect(await probe(ctx, CALLER, sid)).toBe(5);
    expect(await readFile(sessionDataFile(stagingRoot, sid), "utf8")).toBe("hello");
    await abort(ctx, CALLER, sid);
  });

  it("客户端发完 chunkMaxBytes + 1 字节后卡死：并发 probe 与 abort 不被阻塞，append 在有界 timeoutMs 内回 too_large", async () => {
    const sid = await begin(ctx, CALLER, {
      projectId: PROJECT_ID,
      filename: "stalled.bin",
      declaredBytes: 0,
    });
    let markTailEntered!: () => void;
    const tailEntered = new Promise<void>((resolve) => {
      markTailEntered = resolve;
    });
    const { stream, stats } = trackedStream([new Uint8Array(CHUNK_MAX + 1).fill(0x55)], {
      stallAfter: 1,
      onStall: markTailEntered,
    });

    const started = performance.now();
    const oversizePromise = append(ctx, CALLER, sid, 0, stream, {
      headroomBytes: 1024,
      timeoutMs: 80,
    });

    await tailEntered;
    // 排尾挂起等待期间，并发 probe 与 abort 都不应被卡住。
    expect(await probe(ctx, CALLER, sid)).toBe(0);
    expect(await abort(ctx, CALLER, sid)).toBe(true);

    const result = await oversizePromise;
    expect(result).toEqual({ kind: "too_large" });
    expect(performance.now() - started).toBeLessThan(600);
    expect(stats().canceled).toBe(true);
  });
});
