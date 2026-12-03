import { describe, expect, it } from "vitest";
import {
  compatErrorNote,
  compatPhase,
  compatProgress,
  compatStatus,
  localTimestamp,
  stripPlatformKeys,
  toCompatEntry,
} from "./compat.ts";
import type { JobKind, JobRow, JobStatus } from "./schema.ts";

/**
 * 兼容面的翻译（设计 09「翻译层怎么翻」；规格 DJ-64）：六种状态乘两种方向表驱动，清单条目恰好十个键。不碰数据库。
 */

const T0 = new Date("2026-12-03T00:00:00.000Z");

function row(kind: JobKind, status: JobStatus, patch: Partial<JobRow> = {}): JobRow {
  return {
    id: "0f0e0d0c-0b0a-4908-8706-050403020100",
    seq: 7,
    projectId: "1f0e0d0c-0b0a-4908-8706-050403020101",
    kind,
    filename: "a.pdf",
    status,
    size: 300,
    declaredBytes: 1000,
    reason: "",
    params: null,
    createdById: null,
    lastActorId: null,
    attempt: 1,
    serverId: null,
    serverName: "",
    createdAt: T0,
    startedAt: null,
    finishedAt: null,
    ...patch,
  };
}

describe("状态与进度（六种状态乘两种方向）", () => {
  it("status：收件中算 queued，其余同名", () => {
    expect(compatStatus("receiving")).toBe("queued");
    for (const status of ["queued", "running", "done", "failed", "canceled"] as const)
      expect(compatStatus(status)).toBe(status);
  });

  it("导入的 phase：receiving、queued、ingesting、done；失败或已取消的看派没派过", () => {
    expect(compatPhase("ingest", "receiving", null)).toBe("receiving");
    expect(compatPhase("ingest", "queued", null)).toBe("queued");
    expect(compatPhase("ingest", "running", T0)).toBe("ingesting");
    expect(compatPhase("ingest", "done", T0)).toBe("done");
    expect(compatPhase("ingest", "failed", null)).toBe("queued");
    expect(compatPhase("ingest", "failed", T0)).toBe("ingesting");
    expect(compatPhase("ingest", "canceled", null)).toBe("queued");
    expect(compatPhase("ingest", "canceled", T0)).toBe("ingesting");
  });

  it("导出的 phase：排队、在跑、失败都是 exporting，完成 ready", () => {
    for (const status of ["queued", "running", "failed", "canceled", "receiving"] as const)
      expect(compatPhase("export", status, null), status).toBe("exporting");
    expect(compatPhase("export", "done", T0)).toBe("ready");
  });

  it("progress：导入是已收和申报；导出只在完成时有数（都是成品大小）", () => {
    expect(compatProgress("ingest", "queued", 300, 1000, null)).toEqual({
      phase: "queued",
      done: 300,
      total: 1000,
    });
    expect(compatProgress("export", "running", 0, 0, T0)).toEqual({
      phase: "exporting",
      done: 0,
      total: 0,
    });
    expect(compatProgress("export", "done", 1024, 0, T0)).toEqual({
      phase: "ready",
      done: 1024,
      total: 1024,
    });
  });

  it("error、note：失败的原因进 error，已取消和重新排队的进 note，没有都是空串", () => {
    expect(compatErrorNote("failed", "工程没有接导入接口")).toEqual({
      error: "工程没有接导入接口",
      note: "",
    });
    expect(compatErrorNote("canceled", "平台重启时没收完")).toEqual({
      error: "",
      note: "平台重启时没收完",
    });
    expect(compatErrorNote("queued", "平台重启，重新排队").note).toBe("平台重启，重新排队");
    expect(compatErrorNote("done", "")).toEqual({ error: "", note: "" });
  });
});

describe("ts 与清单条目（规格 DJ-64、DJ-66；裁决 6）", () => {
  it("ts 是 YYYY-MM-DD HH:MM:SS，取平台进程的本地时间", () => {
    const local = new Date(2026, 11, 3, 14, 5, 9);
    expect(localTimestamp(local)).toBe("2026-12-03 14:05:09");
    expect(localTimestamp(new Date(2026, 0, 2, 3, 4, 5))).toBe("2026-01-02 03:04:05");
  });

  it("条目恰好十个键：id 等于序号，app 是短名，error 和 note 是人话", () => {
    const entry = toCompatEntry(
      row("ingest", "failed", { reason: "工程没有接导入接口", startedAt: T0 }),
      "demo",
    );
    expect(Object.keys(entry).sort()).toEqual(
      ["id", "ts", "app", "filename", "kind", "size", "status", "progress", "error", "note"].sort(),
    );
    expect(entry).toMatchObject({
      id: 7,
      app: "demo",
      kind: "ingest",
      size: 300,
      status: "failed",
      progress: { phase: "ingesting", done: 300, total: 1000 },
      error: "工程没有接导入接口",
      note: "",
    });
  });
});

describe("业务参数（规格 DJ-27）", () => {
  it("剥掉 out_path、filename 两个键，其余原样", () => {
    expect(stripPlatformKeys({ ids: [1, 2], out_path: "/x", filename: "y" })).toEqual({
      ids: [1, 2],
    });
    expect(stripPlatformKeys({})).toEqual({});
  });
});
