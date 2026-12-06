import { describe, expect, it } from "vitest";
import {
  BACKUP_STALE_MS,
  auditReasonText,
  authorityLine,
  backupInfo,
  declarationInfo,
  deploySummary,
  formatAgo,
  formatBytes,
  kindMismatchLabel,
  measureLine,
  pathStateInfo,
  projectTitleOf,
  sidecarsLine,
} from "./data-map.ts";
import { formatLocalTime } from "./time.ts";

describe("data-map helpers", () => {
  it("formatBytes delegates to the unified byte formatter", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe("3.0 GB");
  });

  it("projectTitleOf prefers displayName and falls back to slug", () => {
    expect(projectTitleOf({ displayName: "证书管理", slug: "certm" })).toBe("证书管理");
    expect(projectTitleOf({ displayName: "", slug: "certm" })).toBe("certm");
  });

  it("formatAgo formats seconds, minutes, hours, days, and invalid values", () => {
    const now = Date.parse("2026-12-06T12:00:00.000Z");
    const cases: Array<[string, string]> = [
      ["", ""],
      ["not-a-date", ""],
      ["2026-12-06T11:59:30.000Z", "不到 1 分钟前"],
      ["2026-12-06T12:01:00.000Z", "不到 1 分钟前"],
      ["2026-12-06T11:55:00.000Z", "5 分钟前"],
      ["2026-12-06T09:00:00.000Z", "3 小时前"],
      ["2026-12-04T12:00:00.000Z", "2 天前"],
    ];
    for (const [iso, expected] of cases) {
      expect(formatAgo(iso, now)).toBe(expected);
    }
  });

  it("authorityLine covers all four authority cases (DM-21, DM-61)", () => {
    expect(
      authorityLine({
        authority: { state: "single", serverId: "s1", serverName: "生产一" },
        locations: [],
      }),
    ).toBe("权威库：生产一");
    expect(
      authorityLine({
        authority: { state: "single", serverId: "", serverName: "" },
        locations: [],
      }),
    ).toBe("权威库：在你看不见的一台服务器上");
    expect(
      authorityLine({
        authority: { state: "none", serverId: "", serverName: "" },
        locations: [{} as never],
      }),
    ).toBe("还没有发成过");
    expect(
      authorityLine({
        authority: { state: "none", serverId: "", serverName: "" },
        locations: [],
      }),
    ).toBe("还没有绑定服务器");
  });

  it("deploySummary formats short commit and timestamp or not deployed", () => {
    expect(deploySummary({ deployedCommit: "", deployedAt: "" })).toEqual({
      shortCommit: "",
      text: "还没有发成过",
    });
    const at = "2026-12-06T10:00:00.000Z";
    expect(
      deploySummary({
        deployedCommit: "abcdef1234567890abcdef1234567890abcdef12",
        deployedAt: at,
      }),
    ).toEqual({
      shortCommit: "abcdef1",
      text: `发成 abcdef1 · ${formatLocalTime(at)}`,
    });
  });

  it("measureLine handles problem with and without previous measurement (DM-35)", () => {
    const now = Date.parse("2026-12-06T12:00:00.000Z");
    const tenMinAgo = "2026-12-06T11:50:00.000Z";
    expect(measureLine({ problem: "连不上这台服务器", measuredAt: tenMinAgo }, now)).toEqual({
      tone: "warn",
      text: "连不上这台服务器，以下是 10 分钟前量到的",
    });
    expect(measureLine({ problem: "连不上这台服务器", measuredAt: "" }, now)).toEqual({
      tone: "warn",
      text: "连不上这台服务器",
    });
    expect(measureLine({ problem: "", measuredAt: tenMinAgo }, now)).toEqual({
      tone: "neutral",
      text: `量于 ${formatLocalTime(tenMinAgo)}`,
    });
    expect(measureLine({ problem: "", measuredAt: "" }, now)).toEqual({
      tone: "neutral",
      text: "还没有量到",
    });
  });

  it("declarationInfo covers all five sources including empty deployed and pending unreadable", () => {
    expect(
      declarationInfo({
        source: "deployed",
        paths: [{ path: "data/a.db", kind: "file", note: "" }],
        reason: "",
      }),
    ).toBeNull();
    expect(declarationInfo({ source: "deployed", paths: [], reason: "" })).toEqual({
      tone: "neutral",
      text: "这一版没有声明数据路径",
    });
    expect(declarationInfo({ source: "missing", paths: [], reason: "" })).toEqual({
      tone: "neutral",
      text: "这一版没有声明数据路径",
    });
    expect(
      declarationInfo({ source: "invalid", paths: [], reason: "这一版的数据声明不合形" }),
    ).toEqual({
      tone: "fail",
      text: "这一版的数据声明不合形",
    });
    expect(declarationInfo({ source: "invalid", paths: [], reason: "" })).toEqual({
      tone: "fail",
      text: "这一版的数据声明不合形",
    });
    expect(declarationInfo({ source: "invalid", paths: [], reason: "缺少 paths" })).toEqual({
      tone: "fail",
      text: "缺少 paths",
    });
    expect(
      declarationInfo({
        source: "unreadable",
        paths: [],
        reason: "还没有量到这一处，下一轮再试",
      }),
    ).toEqual({
      tone: "warn",
      text: "还没有量到这一处，下一轮再试",
    });
    expect(declarationInfo({ source: "not_deployed", paths: [], reason: "" })).toEqual({
      tone: "neutral",
      text: "还没有发成过",
    });
  });

  it("auditReasonText avoids duplicating the audit prefix when backend already provides it", () => {
    expect(auditReasonText("")).toBe("");
    expect(auditReasonText("完整性检查没有量成：连不上这台服务器")).toBe(
      "完整性检查没有量成：连不上这台服务器",
    );
    expect(auditReasonText("完整性检查的命令回了读不懂的结果")).toBe(
      "完整性检查的命令回了读不懂的结果",
    );
    expect(auditReasonText("有的目录量不到（权限不够，或名字带控制字符）")).toBe(
      "完整性检查没量成：有的目录量不到（权限不够，或名字带控制字符）",
    );
  });

  it("pathStateInfo distinguishes present, missing, and unreadable", () => {
    expect(pathStateInfo("present")).toEqual({ tone: "ok", label: "在" });
    expect(pathStateInfo("missing")).toEqual({ tone: "neutral", label: "不在" });
    expect(pathStateInfo("unreadable")).toEqual({ tone: "warn", label: "量不到" });
  });

  it("kindMismatchLabel flags file/dir mismatches only when present", () => {
    expect(kindMismatchLabel({ state: "present", kind: "file", isDir: true })).toBe("实际是目录");
    expect(kindMismatchLabel({ state: "present", kind: "dir", isDir: false })).toBe("实际是文件");
    expect(kindMismatchLabel({ state: "present", kind: "file", isDir: false })).toBeNull();
    expect(kindMismatchLabel({ state: "missing", kind: "file", isDir: true })).toBeNull();
  });

  it("sidecarsLine lists only present SQLite sidecars", () => {
    expect(sidecarsLine(null)).toBe("");
    expect(sidecarsLine({ wal: null, shm: null, journal: null })).toBe("");
    expect(
      sidecarsLine({
        wal: { size: 2048, modifiedAt: "2026-12-06T10:00:00.000Z" },
        shm: { size: 512, modifiedAt: "2026-12-06T10:00:00.000Z" },
        journal: null,
      }),
    ).toBe("预写日志 2.0 KB、共享内存 512 B");
  });

  it("backupInfo handles null, zero, fresh, stale (>26h), and failed timestamps (DM-50, DM-51)", () => {
    const now = Date.parse("2026-12-06T12:00:00.000Z");
    expect(backupInfo(null, now)).toEqual({
      tone: "neutral",
      text: "未接入备份",
      failedLine: null,
    });
    expect(backupInfo({ count: 0, latestAt: "", latestSize: 0, lastFailedAt: "" }, now)).toEqual({
      tone: "neutral",
      text: "还没有备份",
      failedLine: null,
    });

    const freshAt = new Date(now - 2 * 60 * 60 * 1000).toISOString();
    expect(
      backupInfo({ count: 2, latestAt: freshAt, latestSize: 4096, lastFailedAt: "" }, now),
    ).toEqual({
      tone: "ok",
      text: `2 份 · 最新 ${formatLocalTime(freshAt)}`,
      failedLine: null,
    });

    const staleAt = new Date(now - BACKUP_STALE_MS - 60_000).toISOString();
    const failedAt = new Date(now - 30 * 60 * 1000).toISOString();
    expect(
      backupInfo({ count: 3, latestAt: staleAt, latestSize: 4096, lastFailedAt: failedAt }, now),
    ).toEqual({
      tone: "warn",
      text: `3 份 · 最新 ${formatLocalTime(staleAt)}（超过一天没有备份）`,
      failedLine: `最近一次备份失败：${formatLocalTime(failedAt)}`,
    });
  });
});
