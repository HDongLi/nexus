import type { DatabaseHandle } from "@nexus/db";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  fetchFile,
  jobRow,
  jobRows,
  stageDataJobs,
  type DataJobsStage,
  type JobRow,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";

/**
 * 取件（规格 DJ-29 到 DJ-35；设计 09「取件」，2026-12-03 T-0089）。两族共用同一份用例：页面一族和兼容面的状态码只在「不是已完成的导出」
 * 那一处不同（409 对 400）。成品先经执行器取回暂存，取件是从暂存盘一块一块回的流。
 */

const HOUR = 3_600_000;
const MIB = 1024 * 1024;
let database: DatabaseHandle;
let stage: DataJobsStage;
const db = () => database.db;
const artifact = (row: JobRow): string => join(stage.stagingRoot, "jobs", row.id, row.filename);
const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );
/** 取件：正文是文件的内容（这里都是字母 a），不当 JSON 解。 */
const pageDownload = (row: JobRow, headers: Record<string, string> = {}) =>
  fetchFile(stage.app.app, `/api/v1/data-jobs/${row.id}/download`, {
    cookie: stage.alice.cookie,
    headers,
  });
const compatDownload = (row: JobRow, headers: Record<string, string> = {}) =>
  fetchFile(stage.app.app, `/api/datajobs/${String(row.seq)}/download`, {
    cookie: stage.alice.cookie,
    headers,
  });

/** 请求一次导出并等它收场（连同此前留在排队的）：参考工程往交接路径写 bytes 个字节再回 status。 */
async function exportAndSettle(filename: string, bytes = 1024, status = 200): Promise<JobRow> {
  stage.project.set("export", { status, writeBytes: bytes });
  try {
    const reply = await stage.alice.exportJob({ app: "demo-app", filename });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const seq = (reply.body as { job: number }).job;
    await stage.drain();
    const row = (await jobRows(db())).find((item) => Number(item.seq) === seq);
    if (row === undefined) throw new Error("没有工单");
    return row;
  } finally {
    stage.project.set("export", { status: 200, writeBytes: 1024 });
  }
}

/** 整包传一个小文件并等它收场。 */
async function uploadAndSettle(bytes: string, filename: string): Promise<JobRow> {
  const reply = await stage.alice.upload({ app: "demo-app", filename }, bytes);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  const job = (reply.body as { job: number }).job;
  await stage.drain();
  const row = (await jobRows(db())).find((item) => Number(item.seq) === job);
  if (row === undefined) throw new Error("没有工单");
  return row;
}

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDataJobs(database.db);
  const serverId = await stage.server("app-host");
  await stage.deployed(stage.projectId, serverId, stage.project.port);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("只有成品可取、流式回（规格 DJ-29、DJ-30）", () => {
  it("对排队的导出、已完成的导入、失败的导出各取一次：页面族 409 data_jobs_not_ready，兼容面 400 同一个码", async () => {
    const failed = await exportAndSettle("broken.zip", 10, 500);
    expect(failed.status, dumpWarnings(stage.app)).toBe("failed");
    const ingested = await uploadAndSettle("ingested", "in.pdf");
    expect(ingested.status).toBe("done");
    // 排队的导出最后开：此刻没有别的排队，开了不拨它就是排队。
    const queuedReply = await stage.alice.exportJob({ app: "demo-app", filename: "later.zip" });
    expect(queuedReply.status).toBe(200);
    const queued = (await jobRows(db())).at(-1);
    if (queued === undefined) throw new Error("没有工单");
    expect(queued.status).toBe("queued");
    for (const row of [queued, ingested, failed]) {
      const page = await pageDownload(row);
      expect(page.status, `${row.filename} ${row.status}`).toBe(409);
      expect(page.error?.code).toBe("data_jobs_not_ready");
      expect(page.error?.message).toContain("只有已完成的导出");
      const compat = await compatDownload(row);
      expect(compat.status, `${row.filename} ${row.status}`).toBe(400);
      expect(compat.error?.code).toBe("data_jobs_not_ready");
    }
    // 派出去之后它是已完成的导出：两族都取得到了。
    await stage.drain();
    expect(await jobRow(db(), queued.id)).toMatchObject({ status: "done" });
    expect((await compatDownload(queued)).status).toBe(200);
    expect((await pageDownload(queued)).status).toBe(200);
  }, 30_000);

  it("3 MiB 的成品：回应是流，第一块至多 64 KiB、在读完整份之前就到了；Content-Length 是全长", async () => {
    const row = await exportAndSettle("big-out.bin", 3 * MIB);
    expect(row.status).toBe("done");
    expect((await stat(artifact(row))).size).toBe(3 * MIB);
    const response = await stage.app.app.request(`/api/v1/data-jobs/${row.id}/download`, {
      headers: { host: "127.0.0.1:4261", cookie: stage.alice.cookie },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(3 * MIB));
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("回应没有流");
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value?.byteLength ?? 0).toBeGreaterThan(0);
    expect(first.value?.byteLength ?? MIB).toBeLessThanOrEqual(64 * 1024);
    // 这一块交出去的时候整份还在盘上：没读完的流随手中止，不等它。
    await reader.cancel().catch(() => undefined);
    expect((await stat(artifact(row))).size).toBe(3 * MIB);
  }, 30_000);
});

describe("断点与文件名（规格 DJ-31、DJ-32）", () => {
  let row: JobRow;
  beforeAll(async () => {
    row = await exportAndSettle("report.bin", 1000);
  });

  it("成品 1000 字节：bytes=0- 回 206、1000 字节、Content-Range 是 bytes 0-999/1000；bytes=100-199 回 206、100 字节；两族一样", async () => {
    for (const download of [pageDownload, compatDownload]) {
      const whole = await download(row, { range: "bytes=0-" });
      expect(whole.status).toBe(206);
      expect(whole.headers.get("content-range")).toBe("bytes 0-999/1000");
      expect(whole.headers.get("content-length")).toBe("1000");
      expect(whole.text).toBe("a".repeat(1000));
      const part = await download(row, { range: "bytes=100-199" });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe("bytes 100-199/1000");
      expect(part.headers.get("content-length")).toBe("100");
      expect(part.text).toBe("a".repeat(100));
    }
  });

  it("bytes=1000- 回 416；bytes=abc 回 200 全量；没有 Range 回 200、带 Accept-Ranges: bytes 和 attachment", async () => {
    for (const download of [pageDownload, compatDownload]) {
      const beyond = await download(row, { range: "bytes=1000-" });
      expect(beyond.status).toBe(416);
      expect(beyond.error?.code).toBe("data_jobs_range_not_satisfiable");
      expect(beyond.error?.message).toContain("超出了文件的大小");
      const malformed = await download(row, { range: "bytes=abc" });
      expect(malformed.status).toBe(200);
      expect(malformed.text).toBe("a".repeat(1000));
      const plain = await download(row);
      expect(plain.status).toBe(200);
      expect(plain.headers.get("accept-ranges")).toBe("bytes");
      expect(plain.headers.get("content-disposition")).toBe(
        "attachment; filename=\"report.bin\"; filename*=UTF-8''report.bin",
      );
      expect(plain.text).toBe("a".repeat(1000));
    }
  });

  it("成品名是中文：两个文件名都在——filename* 按 RFC 5987 解出来是原名，filename 是 ASCII 的兜底", async () => {
    const named = await exportAndSettle("结果 报表.zip", 8);
    for (const download of [pageDownload, compatDownload]) {
      const reply = await download(named);
      expect(reply.status).toBe(200);
      const disposition = reply.headers.get("content-disposition") ?? "";
      const encoded = /filename\*=UTF-8''([^;]+)/u.exec(disposition)?.[1] ?? "";
      expect(decodeURIComponent(encoded)).toBe("结果 报表.zip");
      const ascii = /filename="([^"]*)"/u.exec(disposition)?.[1] ?? "";
      expect(ascii).not.toContain("结");
      expect(/^[\x20-\x7e]+$/u.test(ascii)).toBe(true);
      expect(disposition).toMatch(/^attachment; /u);
      // ASCII 的名字：两种写法解出来都是原名。
      const plain = await download(row);
      const both = plain.headers.get("content-disposition") ?? "";
      expect(/filename="([^"]*)"/u.exec(both)?.[1]).toBe("report.bin");
      expect(decodeURIComponent(/filename\*=UTF-8''([^;]+)/u.exec(both)?.[1] ?? "")).toBe(
        "report.bin",
      );
    }
  });
});

describe("成品已清扫、取走窗、成品不再改（规格 DJ-33、DJ-34、DJ-35）", () => {
  it("把暂存里的成品直接删掉再取件：两族都 410 data_jobs_artifact_gone，文案说请重新导出", async () => {
    const row = await exportAndSettle("gone.zip", 16);
    await rm(artifact(row), { force: true });
    for (const download of [pageDownload, compatDownload]) {
      const reply = await download(row, { range: "bytes=0-" });
      expect(reply.status).toBe(410);
      expect(reply.error?.code).toBe("data_jobs_artifact_gone");
      expect(reply.error?.message).toContain("重新导出");
    }
  });

  it("完成后 23 小时取件 206；取三次后再取仍在；满 24 小时拨一轮清扫：暂存里没有它、记录也不在了，再取 404", async () => {
    const row = await exportAndSettle("window.zip", 12);
    await stage.advance(23 * HOUR);
    for (let round = 0; round < 4; round += 1) {
      expect(
        (await compatDownload(row, { range: "bytes=0-" })).status,
        `第 ${String(round + 1)} 次`,
      ).toBe(206);
    }
    expect(await exists(artifact(row))).toBe(true);
    expect(await jobRow(db(), row.id)).toMatchObject({ status: "done" });
    await stage.advance(HOUR);
    expect(await exists(artifact(row))).toBe(false);
    expect(await jobRow(db(), row.id)).toBeUndefined();
    for (const download of [pageDownload, compatDownload])
      expect((await download(row)).status).toBe(404);
  }, 30_000);

  it("重试一条失败的导出并让它成功：取到的内容是参考工程第二次写的那一份", async () => {
    const failed = await exportAndSettle("twice.zip", 10, 500);
    expect(failed.status).toBe("failed");
    expect(await exists(artifact(failed))).toBe(false);
    stage.project.set("export", { status: 200, writeBytes: 30 });
    try {
      const retry = await stage.alice.request(`/api/v1/data-jobs/${failed.id}/retry`, {
        method: "POST",
      });
      expect(retry.status).toBe(200);
      await stage.tick();
      const done = await jobRow(db(), failed.id);
      expect(done).toMatchObject({ status: "done", attempt: 2, size: "30" });
      expect((await readFile(artifact(done ?? failed))).equals(Buffer.alloc(30, 0x61))).toBe(true);
      const reply = await compatDownload(done ?? failed);
      expect(reply.status).toBe(200);
      expect(reply.text).toBe("a".repeat(30));
    } finally {
      stage.project.set("export", { status: 200, writeBytes: 1024 });
    }
  }, 30_000);
});
