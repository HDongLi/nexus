import type { DatabaseHandle } from "@nexus/db";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  jobRows,
  sessionRows,
  stageDataJobs,
  type DataJobsStage,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 分片会话的五个动作（规格 DJ-12、DJ-14 到 DJ-21；设计 09「分片会话」，2026-12-03 T-0089）。
 * 这一片的上限设成 1 KiB（缺省 1 MiB，规格 DJ-16 的单元测试钉缺省值），好让「超过上限」用 1025 个字节就能验。
 * 盘上的数据文件是真相：每次探测都是 stat 它。
 */

const HOUR = 3_600_000;
const KIB = 1024;
let database: DatabaseHandle;
let stage: DataJobsStage;
const db = () => database.db;
const dataFile = (sid: string): string => join(stage.stagingRoot, "sessions", sid, "data");
const sessionDir = (sid: string): string => join(stage.stagingRoot, "sessions", sid);
const sizeOf = async (path: string): Promise<number | undefined> =>
  stat(path).then(
    (info) => info.size,
    () => undefined,
  );
const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );
const strip = (body: unknown): string => JSON.stringify(body).replace(/"requestId":"[^"]*"/, "");
const NO_SID = "0123456789abcdef0123456789abcdef";

/** 开一个会话，回会话编号。申报长度（size）给数字。 */
async function open(query: Record<string, string | number | undefined> = {}): Promise<string> {
  const reply = await stage.alice.begin({ app: "demo-app", ...query });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return (reply.body as { sid: string }).sid;
}

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDataJobs(database.db, { tuning: { chunkMaxBytes: KIB } });
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("开会话、探测、追加（规格 DJ-12、DJ-14、DJ-15、DJ-16、DJ-17）", () => {
  it("开会话：会话表一行，工程、文件名、申报长度、开的人、编号五个字段对上；数据文件 0 字节；回的 offset 是 0", async () => {
    const sid = await open({ filename: "report.pdf", size: 10 });
    expect(sid).toMatch(/^[0-9a-f]{32}$/u);
    const row = (await sessionRows(db())).find((item) => item.id === sid);
    expect(row).toMatchObject({
      project_id: stage.projectId,
      filename: "report.pdf",
      declared_bytes: "10",
      created_by_id: stage.alice.id,
    });
    expect(await sizeOf(dataFile(sid))).toBe(0);
    const bare = await open();
    expect((await sessionRows(db())).find((item) => item.id === bare)).toMatchObject({
      filename: "upload.bin",
      declared_bytes: "0",
    });
  });

  it("追加两片后探测：size 是两片之和；盘上 6 字节时从 0、从 3 追加都是 409（文案带盘上的字节数），回探到 6 再追加：9", async () => {
    const sid = await open();
    expect(await stage.alice.append(sid, 0, "abc")).toMatchObject({
      status: 200,
      body: { ok: true, size: 3 },
    });
    expect(await stage.alice.append(sid, 3, "def")).toMatchObject({
      status: 200,
      body: { ok: true, size: 6 },
    });
    expect(await stage.alice.probe(sid)).toMatchObject({
      status: 200,
      body: { ok: true, size: 6 },
    });
    expect(await readFile(dataFile(sid), "utf8")).toBe("abcdef");
    // 规则（规格 DJ-15）：盘上字节数等于 offset 才追加，不等就 409 让客户端回探续传。
    for (const offset of [0, 3]) {
      const again = await stage.alice.append(sid, offset, "x");
      expect(again.status, `offset ${String(offset)}`).toBe(409);
      expect(again.error?.code).toBe("data_jobs_chunk_offset_mismatch");
      expect(again.error?.message).toContain("盘上已经有 6 字节");
    }
    expect((await stage.alice.probe(sid)).body).toEqual({ ok: true, size: 6 });
    expect(await stage.alice.append(sid, 6, "ghi")).toMatchObject({
      status: 200,
      body: { ok: true, size: 9 },
    });
    expect(await readFile(dataFile(sid), "utf8")).toBe("abcdefghi");
    await stage.alice.abortSession(sid);
  });

  it("一片超过上限（这里 1 KiB）：413，一个字节都没落盘，探测不变；再发 10 字节、偏移正确的一片：成功", async () => {
    const sid = await open();
    expect(await stage.alice.append(sid, 0, new Uint8Array(KIB))).toMatchObject({
      status: 200,
      body: { size: KIB },
    });
    const tooBig = await stage.alice.append(sid, KIB, new Uint8Array(KIB + 1));
    expect(tooBig.status).toBe(413);
    expect(tooBig.error?.code).toBe("data_jobs_chunk_too_large");
    expect(tooBig.error?.message).toContain("1024 字节的上限");
    expect(await stage.alice.probe(sid)).toMatchObject({
      status: 200,
      body: { ok: true, size: KIB },
    });
    expect(await sizeOf(dataFile(sid))).toBe(KIB);
    expect(await stage.alice.append(sid, KIB, new Uint8Array(10))).toMatchObject({
      status: 200,
      body: { ok: true, size: KIB + 10 },
    });
    expect(await sizeOf(dataFile(sid))).toBe(KIB + 10);
  });

  it("一次只收一片：并发两片同偏移各 1 KiB：一个 200、一个 409，探测恰好多 1024，文件是成功那片的重复、不交错", async () => {
    const sid = await open();
    const first = new Uint8Array(KIB).fill(0x61);
    const second = new Uint8Array(KIB).fill(0x62);
    const replies = await Promise.all([
      stage.alice.append(sid, 0, first),
      stage.alice.append(sid, 0, second),
    ]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(await stage.alice.probe(sid)).toMatchObject({
      status: 200,
      body: { ok: true, size: KIB },
    });
    const content = await readFile(dataFile(sid));
    expect(content).toHaveLength(KIB);
    const winner = content[0];
    expect(winner === 0x61 || winner === 0x62).toBe(true);
    expect(content.every((byte) => byte === winner)).toBe(true);
  });

  it("探测：没开过的编号、收口后的编号、清扫后的编号各 404，去掉请求号后三个回应体逐字相等", async () => {
    const unknown = await stage.alice.probe(NO_SID);
    expect(unknown.status).toBe(404);
    const sid = await open();
    expect((await stage.alice.append(sid, 0, "bye")).status).toBe(200);
    expect((await stage.alice.finish(sid)).status).toBe(200);
    const finished = await stage.alice.probe(sid);
    expect(finished.status).toBe(404);
    const sweptSid = await open();
    await stage.advance(12 * HOUR);
    const swept = await stage.alice.probe(sweptSid);
    expect(swept.status).toBe(404);
    expect(strip(finished.body)).toBe(strip(unknown.body));
    expect(strip(swept.body)).toBe(strip(unknown.body));
  });
});

describe("收口、放弃、过期清扫（规格 DJ-18、DJ-19、DJ-20、DJ-21）", () => {
  it("申报 10、只传 5 就收口：400；探测仍是 5；补 5 字节再收口：200，工单 10 字节", async () => {
    const sid = await open({ size: 10 });
    await stage.alice.append(sid, 0, "12345");
    const early = await stage.alice.finish(sid);
    expect(early.status).toBe(400);
    expect(early.error?.code).toBe("invalid_request");
    expect(early.error?.message).toContain("盘上 5 字节，申报 10 字节");
    expect(await stage.alice.probe(sid)).toMatchObject({
      status: 200,
      body: { ok: true, size: 5 },
    });
    await stage.alice.append(sid, 5, "67890");
    expect(await stage.alice.finish(sid)).toMatchObject({
      status: 200,
      body: { ok: true, size: 10 },
    });
    expect((await jobRows(db())).at(-1)).toMatchObject({
      status: "queued",
      size: "10",
      declared_bytes: "10",
    });
  });

  it("收口落地：读表一条排队；暂存里那个文件逐字节等于发出的；会话表没有它；探测 404", async () => {
    const before = (await jobRows(db())).length;
    const sid = await open({ filename: "bins/part-1.bin" });
    await stage.alice.append(sid, 0, "hello");
    await stage.alice.append(sid, 5, "world");
    const reply = await stage.alice.finish(sid);
    expect(reply.status).toBe(200);
    const row = (await jobRows(db())).at(-1);
    if (row === undefined) throw new Error("没有工单");
    expect(reply.body).toEqual({ ok: true, job: Number(row.seq), size: 10 });
    expect(await jobRows(db())).toHaveLength(before + 1);
    expect(row).toMatchObject({
      kind: "ingest",
      status: "queued",
      filename: "part-1.bin",
      size: "10",
      declared_bytes: "0",
    });
    expect(await readFile(join(stage.stagingRoot, "jobs", row.id, "part-1.bin"), "utf8")).toBe(
      "helloworld",
    );
    expect((await sessionRows(db())).some((item) => item.id === sid)).toBe(false);
    expect(await exists(sessionDir(sid))).toBe(false);
    expect((await stage.alice.probe(sid)).status).toBe(404);
  });

  it("没数据的会话收口 400", async () => {
    const sid = await open();
    const empty = await stage.alice.finish(sid);
    expect(empty.status).toBe(400);
    expect(empty.error?.message).toContain("没有数据");
    await stage.alice.abortSession(sid);
  });

  it("放弃：会话表没有它，暂存里没有它的目录，探测 404；再放弃 404", async () => {
    const sid = await open();
    await stage.alice.append(sid, 0, "gone");
    expect(await exists(sessionDir(sid))).toBe(true);
    expect(await stage.alice.abortSession(sid)).toMatchObject({ status: 200, body: { ok: true } });
    expect((await sessionRows(db())).some((item) => item.id === sid)).toBe(false);
    expect(await exists(sessionDir(sid))).toBe(false);
    expect((await stage.alice.probe(sid)).status).toBe(404);
    expect((await stage.alice.abortSession(sid)).status).toBe(404);
  });

  it("过期清扫（注入时钟）：拨 11 小时活动一次、再拨 11 小时仍在；从最后一次活动起拨满 12 小时拨一轮：没了；新开的拨满 12 小时没人动、拨一轮：也没了", async () => {
    const sid = await open();
    await stage.advance(11 * HOUR);
    await stage.alice.append(sid, 0, "x");
    await stage.advance(11 * HOUR);
    expect((await sessionRows(db())).some((item) => item.id === sid)).toBe(true);
    expect(await exists(dataFile(sid))).toBe(true);
    await stage.advance(12 * HOUR);
    expect((await sessionRows(db())).some((item) => item.id === sid)).toBe(false);
    expect(await exists(sessionDir(sid))).toBe(false);
    const fresh = await open();
    await stage.advance(12 * HOUR);
    expect((await sessionRows(db())).some((item) => item.id === fresh)).toBe(false);
    expect(await exists(sessionDir(fresh))).toBe(false);
    // 没满 12 小时的留着：上一条用例收口后没有别的会话。
    expect(await sessionRows(db())).toHaveLength(0);
    expect(await readdir(join(stage.stagingRoot, "sessions"))).toHaveLength(0);
  }, 30_000);

  it("会话里的东西不进工单、不派：收口之前拨三轮，参考工程的调用数不涨、工单数不变", async () => {
    const calls = stage.project.calls.length;
    const jobs = (await jobRows(db())).length;
    const sid = await open();
    await stage.alice.append(sid, 0, "wait");
    for (let round = 0; round < 3; round += 1) await stage.tick();
    expect(stage.project.calls).toHaveLength(calls);
    expect(await jobRows(db())).toHaveLength(jobs);
    await stage.alice.abortSession(sid);
  });
});

describe("很长的文件名（规格 DJ-13；2026-12-03 审查 D-06：上限按 UTF-8 字节算）", () => {
  it("130 个表情（520 字节）的名字：开会话、追加、收口都成；工单的文件名截到 252 字节（63 个表情），暂存里就是它，会话没了", async () => {
    const long = "😀".repeat(130);
    const sid = await open({ filename: long });
    await stage.alice.append(sid, 0, "abc");
    const finished = await stage.alice.finish(sid);
    expect(finished.status, JSON.stringify(finished.body)).toBe(200);
    const row = (await jobRows(db())).at(-1);
    const cut = "😀".repeat(63);
    expect(row).toMatchObject({ filename: cut, status: "queued", size: "3" });
    expect(Buffer.byteLength(row?.filename ?? "", "utf8")).toBe(252);
    expect(await readFile(join(stage.stagingRoot, "jobs", row?.id ?? "", cut), "utf8")).toBe("abc");
    expect((await sessionRows(db())).find((item) => item.id === sid)).toBeUndefined();
    // 收工：这条排队的派掉，别留给别的文件。
    await stage.drain();
  }, 30_000);

  // 这一支只有 Windows 上有自然的触发（NTFS 不收带 * 和 ? 的名字；净化留着它们：它们只当引号里的一个参数用）。
  // Linux 上净化过的名字（至多 255 字节、不含分隔符）文件系统都收，没有自然的触发，这条用例在那边跳过。
  it.skipIf(process.platform !== "win32")(
    "名字在暂存盘上存不下（Windows 不收 a*b?）：收口 400、原因一句人话；会话还在、能放弃；不留半截目录",
    async () => {
      const sid = await open({ filename: "a*b?" });
      await stage.alice.append(sid, 0, "abc");
      const jobs = (await jobRows(db())).length;
      const dirs = (await readdir(join(stage.stagingRoot, "jobs"))).sort();
      const finished = await stage.alice.finish(sid);
      expect(finished.status, JSON.stringify(finished.body)).toBe(400);
      expect(finished.error).toMatchObject({ code: "invalid_request" });
      expect(finished.error?.message).toContain("存不下");
      // 会话和数据文件都还在：探测照旧、能放弃；没有半截的工单目录。
      expect(await stage.alice.probe(sid)).toMatchObject({
        status: 200,
        body: { ok: true, size: 3 },
      });
      expect(await jobRows(db())).toHaveLength(jobs);
      expect((await readdir(join(stage.stagingRoot, "jobs"))).sort()).toEqual(dirs);
      // 日志里那一行只带 code、syscall 和会话编号：消息、路径、调用栈都不在（2026-12-04 审查复核新出的问题 2）。
      const logged = stage.app.log
        .entries()
        .filter((entry) => entry.sessionId === sid && entry.level === 40);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ code: expect.any(String), syscall: "rename" });
      expect(JSON.stringify(logged)).not.toContain(stage.stagingRoot);
      expect(await stage.alice.abortSession(sid)).toMatchObject({
        status: 200,
        body: { ok: true },
      });
    },
    30_000,
  );
});
