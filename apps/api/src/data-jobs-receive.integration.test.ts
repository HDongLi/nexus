import { createDataJobsRepo } from "@nexus/data-jobs";
import type { DatabaseHandle } from "@nexus/db";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codeOf, rawRequest, type RawOptions, type RawReply } from "./testing/raw-http.ts";
import {
  dataJobsEvents,
  HOST,
  jobRow,
  jobRows,
  stageDataJobs,
  type DataJobsStage,
  type JobRow,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { listenOnLoopback, type Listener } from "./testing/git-stage.ts";

/**
 * 整包收件（规格 DJ-07 到 DJ-11；设计 09「收件（整包）」，2026-12-03 T-0089）。
 * 收件的请求走真监听加原始套接字（node:http）：请求体一块一块发、发一半停住、只发一半就关掉写端，app.request() 做不到这些。
 */

const MIB = 1024 * 1024;
const KIB = 1024;
let database: DatabaseHandle;
let stage: DataJobsStage;
let listener: Listener;
let progressWrites = 0;
/** 领单那一句被问到的工单编号（只记不改）：DJ-08 那条要证明收件途中跑过的那一拍没问过收件中的那条。 */
let claimAsks: string[] = [];
const db = () => database.db;
const chunk = (size: number, fill = 0x61): Uint8Array => new Uint8Array(size).fill(fill);
const lastJob = async (): Promise<JobRow> => {
  const row = (await jobRows(db())).at(-1);
  if (row === undefined) throw new Error("没有工单");
  return row;
};
const stagingFile = (row: JobRow, filename = row.filename): string =>
  join(stage.stagingRoot, "jobs", row.id, filename);
const sizeOf = (path: string): Promise<number | undefined> =>
  stat(path).then(
    (info) => info.size,
    () => undefined,
  );
/** 真时间里等一个异步条件成立。 */
async function eventually(
  what: string,
  probe: () => Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await probe())) {
    if (performance.now() > deadline) throw new Error(`等不到「${what}」`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const noPath = (text: string): void => {
  expect(text).not.toContain(stage.stagingRoot);
  expect(text).not.toContain(stage.handoffRoot);
};

/** 发一次整包收件：声明的长度、块、额外的选项都由调用方定。 */
function post(
  body: { filename?: string; declared: number; chunks: Uint8Array[] },
  more: Partial<RawOptions> = {},
): Promise<RawReply> {
  const options: RawOptions = {
    port: listener.port,
    method: "POST",
    path: `/api/datajobs?app=demo-app${body.filename === undefined ? "" : `&filename=${body.filename}`}`,
    headers: {
      host: HOST.host,
      cookie: stage.alice.cookie,
      "content-type": "application/octet-stream",
      "content-length": String(body.declared),
    },
    chunks: body.chunks,
    ...more,
  };
  return rawRequest(options);
}

beforeAll(async () => {
  database = await createTestDatabase();
  // 数一数收件进度落库几次（规格 DJ-09）：仓储换成会数的，其余照真。领单那一句也包一层、只记被问到的编号（2026-12-03 审查 D-04）。
  const real = createDataJobsRepo();
  stage = await stageDataJobs(database.db, {
    repo: {
      ...real,
      setProgress: (ex, id, size) => {
        progressWrites += 1;
        return real.setProgress(ex, id, size);
      },
      async claim(tx, id, patch) {
        claimAsks.push(id);
        return real.claim(tx, id, patch);
      },
    },
  });
  listener = await listenOnLoopback(stage.app.app);
}, 60_000);

afterAll(async () => {
  await listener.close();
  await stage.close();
  await database.close();
});

describe("整包收件（规格 DJ-07、DJ-10）", () => {
  it("3 MiB 的请求体：200，读表一条导入工单，size 等于 3 MiB，暂存里那个文件的字节数相同；收齐后是排队，派工器下一拍派出", async () => {
    const serverId = await stage.server("app-host");
    await stage.deployed(stage.projectId, serverId, stage.project.port);
    const total = 3 * MIB;
    const reply = await post({ filename: "big.bin", declared: total, chunks: [chunk(total)] });
    expect(reply.error, dumpWarnings(stage.app)).toBeUndefined();
    expect(reply.status, reply.text).toBe(200);
    const row = await lastJob();
    expect(JSON.parse(reply.text ?? "{}")).toEqual({ ok: true, job: Number(row.seq), size: total });
    expect(row).toMatchObject({
      kind: "ingest",
      filename: "big.bin",
      status: "queued",
      size: String(total),
      declared_bytes: String(total),
    });
    expect(await sizeOf(stagingFile(row))).toBe(total);
    const calls = stage.project.calls.length;
    await stage.tick();
    expect(stage.project.calls).toHaveLength(calls + 1);
    expect(await jobRow(db(), row.id)).toMatchObject({ status: "done", server_name: "app-host" });
    await expect(stat(stagingFile(row))).rejects.toThrow();
  }, 30_000);

  it("一块一块慢慢发：第一块发出后、客户端还没发完，暂存文件里已经有字节（不整份读进内存再写）", async () => {
    const total = 256 * KIB;
    const parts = [
      chunk(64 * KIB, 0x61),
      chunk(64 * KIB, 0x62),
      chunk(64 * KIB, 0x63),
      chunk(64 * KIB, 0x64),
    ];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sending = post(
      { filename: "slow.bin", declared: total, chunks: parts },
      { waitFor: gate },
    );
    let row: JobRow | undefined;
    await eventually("暂存文件里已经有字节", async () => {
      row = (await jobRows(db())).find(
        (item) => item.filename === "slow.bin" && item.status === "receiving",
      );
      const size = row === undefined ? undefined : await sizeOf(stagingFile(row));
      return size !== undefined && size > 0 && size < total;
    });
    const seen = await sizeOf(stagingFile(row ?? (await lastJob())));
    expect(seen).toBeGreaterThanOrEqual(64 * KIB);
    expect(seen).toBeLessThan(total);
    release();
    const reply = await sending;
    expect(reply.status, reply.text).toBe(200);
    expect(await sizeOf(stagingFile(await lastJob()))).toBe(total);
    // 收齐后排队的这一条在这里派掉，别留给后面的用例当「不是自己的在途工单」。
    await stage.tick();
    expect((await lastJob()).status).toBe("done");
  }, 30_000);
});

describe("收件中、收不全（规格 DJ-08、DJ-09、DJ-11）", () => {
  it("客户端发一半停住：工单是收件中，拨三轮派工参考工程的调用数是 0；放开后收齐：下一拍才派", async () => {
    const total = 128 * KIB;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = stage.project.calls.length;
    const sending = post(
      { filename: "hold.bin", declared: total, chunks: [chunk(64 * KIB), chunk(64 * KIB)] },
      { waitFor: gate },
    );
    let row: JobRow | undefined;
    await eventually("工单开了、文件里有第一块", async () => {
      row = (await jobRows(db())).find((item) => item.filename === "hold.bin");
      return row !== undefined && (await sizeOf(stagingFile(row))) === 64 * KIB;
    });
    expect(row?.status).toBe("receiving");
    for (let round = 0; round < 3; round += 1) await stage.tick();
    expect(stage.project.calls).toHaveLength(calls);
    expect(await jobRow(db(), row?.id ?? "")).toMatchObject({ status: "receiving" });
    // 上面三轮放的是空队列（收件中的工单不叫醒派工器，此刻也没有排队的）：真让派工器跑一拍——叫醒一拍、放掉、等它跑完。
    // 这一拍要结束，而且领单没被问过收件中的这一条：取排队的只取排队的（规格 DJ-08；2026-12-03 审查 D-04）。
    const asked = claimAsks.length;
    stage.app.dataJobs.handoff.wake();
    const beat = stage.tick();
    const finished = await Promise.race([
      beat.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 5_000)),
    ]);
    expect(finished, "派工器这一拍 5 秒没有结束").toBe(true);
    expect(claimAsks.slice(asked)).not.toContain(row?.id);
    expect(stage.project.calls).toHaveLength(calls);
    expect(await jobRow(db(), row?.id ?? "")).toMatchObject({ status: "receiving" });
    release();
    const reply = await sending;
    expect(reply.status, reply.text).toBe(200);
    const queued = await jobRow(db(), row?.id ?? "");
    expect(queued).toMatchObject({ status: "queued", size: String(total) });
    expect(stage.project.calls).toHaveLength(calls);
    await stage.tick();
    expect(stage.project.calls).toHaveLength(calls + 1);
    expect(await jobRow(db(), row?.id ?? "")).toMatchObject({ status: "done" });
  }, 30_000);

  it("慢慢发 10 秒（注入时钟）：读表的进度更新不超过 4 次；清单里 size 单调不减；收齐后 size 是全长", async () => {
    const total = 640 * KIB;
    const parts = Array.from({ length: 10 }, () => chunk(64 * KIB));
    const sizes: number[] = [];
    const entryOf = async (): Promise<number | undefined> => {
      const reply = await stage.alice.compatList("?app=demo-app");
      const entry = (reply.body as { jobs: Array<{ filename: string; size: number }> }).jobs.find(
        (item) => item.filename === "clocked.bin",
      );
      return entry?.size;
    };
    // 每发完一块：拨表 1 秒、读一次清单（相当于客户端在看进度）。
    const options: RawOptions = {
      port: listener.port,
      method: "POST",
      path: "/api/datajobs?app=demo-app&filename=clocked.bin",
      headers: {
        host: HOST.host,
        cookie: stage.alice.cookie,
        "content-type": "application/octet-stream",
        "content-length": String(total),
      },
      chunks: parts,
      get waitFor() {
        return (async () => {
          stage.clock.tick(1_000);
          const size = await entryOf();
          if (size !== undefined) sizes.push(size);
        })();
      },
    };
    const before = progressWrites;
    const reply = await rawRequest(options);
    expect(reply.status, reply.text).toBe(200);
    expect(progressWrites - before).toBeLessThanOrEqual(4);
    expect(sizes.length).toBeGreaterThan(5);
    for (let index = 1; index < sizes.length; index += 1)
      expect(sizes[index], `第 ${String(index + 1)} 次读`).toBeGreaterThanOrEqual(
        sizes[index - 1] ?? 0,
      );
    expect(await lastJob()).toMatchObject({
      filename: "clocked.bin",
      status: "queued",
      size: String(total),
    });
    await stage.tick();
    expect((await lastJob()).status).toBe("done");
  }, 30_000);

  it("申报 262144 字节、只发 4096 字节就关掉写端：读表是失败，reason 含「没收完」，暂存里没有文件；拨三轮参考工程的调用数是 0", async () => {
    const calls = stage.project.calls.length;
    const jobs = (await jobRows(db())).length;
    const reply = await post(
      { filename: "short.bin", declared: 256 * KIB, chunks: [chunk(4 * KIB)] },
      { halfClose: true },
    );
    const shown = JSON.stringify({
      status: reply.status,
      error: reply.error,
      reset: reply.reset,
      text: reply.text,
    });
    const full = `${shown}\n${dumpWarnings(stage.app)}`;
    // 收场的次序：置失败的事务提交之后才删暂存文件——等两样都落地再读。
    let row: JobRow | undefined;
    await eventually("收不全的那条工单收场、暂存里的文件删掉", async () => {
      row = (await jobRows(db())).find(
        (item) => item.filename === "short.bin" && item.status === "failed",
      );
      return row !== undefined && (await sizeOf(stagingFile(row))) === undefined;
    });
    expect(row, full).toBeDefined();
    if (row === undefined) throw new Error("没有工单");
    expect(row.reason, shown).toContain("没收完");
    // 「收到 N 字节」是平台真落盘的字节数：这么小的请求连同结束标志一起到，服务端读到之前流就被判中断了，N 是 0；
    // 慢速上传中途断开时 N 是断开前落盘的数。申报的字节数照实写。
    expect(row.reason).toMatch(/^文件没收完：收到 \d+ 字节，申报 262144 字节$/u);
    // 关了写端的读得到回应：400（连接在请求体没传完时就收掉了，正文可能是空的，不保证带失败体）；正文里不带暂存里的路径。
    expect(reply.error, full).toBeUndefined();
    expect(reply.status, full).toBe(400);
    if ((reply.text ?? "") !== "") {
      expect(codeOf(reply).code).toBe("invalid_request");
      expect(codeOf(reply).message).toContain("没收完");
    }
    noPath(reply.text ?? "");
    for (let round = 0; round < 3; round += 1) await stage.tick();
    expect(stage.project.calls).toHaveLength(calls);
    expect(await jobRows(db())).toHaveLength(jobs + 1);
    const events = await dataJobsEvents(db(), row.id);
    expect(events.map((event) => event.type)).toEqual(["data-jobs.job.failed"]);
    expect(events[0]?.payload).toMatchObject({ cause: "short_read" });
  }, 30_000);
});

describe("很长的文件名整包上传（规格 DJ-13；2026-12-03 审查 D-06：上限按 UTF-8 字节算）", () => {
  it("130 个表情（520 字节）的名字：200；工单的文件名截到 252 字节（63 个表情），暂存里就是它，原因不是磁盘", async () => {
    const reply = await stage.alice.upload({ app: "demo-app", filename: "😀".repeat(130) }, "x");
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const row = await lastJob();
    expect(row).toMatchObject({
      filename: "😀".repeat(63),
      status: "queued",
      size: "1",
      reason: "",
    });
    expect(await sizeOf(stagingFile(row))).toBe(1);
    await stage.tick();
    expect((await jobRow(db(), row.id))?.status).toBe("done");
  }, 30_000);

  it("名字是 .nexus 在 Windows 上的短名 NEXUS~1：换成 upload.bin 存下、照常派完成，工程拿到的路径以它结尾（2026-12-04 审查复核新出的问题 1）", async () => {
    // 开着短名的 Windows 卷上，往 <交接目录>/NEXUS~1 传文件就是往平台的子目录 .nexus 上写：原先派工失败、重试还是这样。
    const reply = await stage.alice.upload({ app: "demo-app", filename: "NEXUS~1" }, "abc");
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const row = await lastJob();
    expect(row).toMatchObject({ filename: "upload.bin", status: "queued", reason: "" });
    expect(await sizeOf(stagingFile(row))).toBe(3);
    const calls = stage.project.calls.length;
    await stage.tick();
    expect(await jobRow(db(), row.id)).toMatchObject({ status: "done" });
    expect(stage.project.calls).toHaveLength(calls + 1);
    expect(String(stage.project.lastBody("ingest")?.staged_path)).toMatch(/\/upload\.bin$/u);
  }, 30_000);
});
