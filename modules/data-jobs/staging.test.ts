import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXPORT_NAME,
  FALLBACK_NAME,
  FILENAME_MAX_BYTES,
  isReservedName,
  isSessionId,
  jobDir,
  jobFile,
  requestFile,
  sanitizeFilename,
  sessionDataFile,
  sessionDir,
  truncateUtf8,
} from "./staging.ts";

/**
 * 暂存盘的纯函数（规格 DJ-13；设计 09「暂存盘的布局」）：文件名净化表驱动，路径由编号拼出来、拼不出暂存根以外的位置。
 * 不碰数据库。
 */

describe("文件名净化（规格 DJ-13）", () => {
  it("只取最后一段：正斜杠、反斜杠都是分隔符", () => {
    expect(sanitizeFilename("a/b.pdf")).toBe("b.pdf");
    expect(sanitizeFilename("a\\b.pdf")).toBe("b.pdf");
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("C:\\Users\\someone\\report.docx")).toBe("report.docx");
  });

  it("去掉首尾空白", () => {
    expect(sanitizeFilename("  b.pdf\t")).toBe("b.pdf");
  });

  it("净化后是空的、只剩点的用缺省名；缺省名可以换", () => {
    for (const raw of ["..", ".", "", "/"]) expect(sanitizeFilename(raw), raw).toBe(FALLBACK_NAME);
    expect(sanitizeFilename(undefined)).toBe(FALLBACK_NAME);
    expect(sanitizeFilename("..", DEFAULT_EXPORT_NAME)).toBe(DEFAULT_EXPORT_NAME);
  });

  it("含控制字符（换行、制表符）不通过：用缺省名", () => {
    expect(sanitizeFilename("a\nb.pdf")).toBe(FALLBACK_NAME);
    expect(sanitizeFilename("a\tb.pdf")).toBe(FALLBACK_NAME);
  });

  it("长的截到至多 255 个 UTF-8 字节，在码点边界上切（文件系统认的是字节；2026-12-03 审查 D-06，规格 DJ-13 写的「码点」改口径）", () => {
    const cases: [string, string][] = [
      ["a".repeat(256), "a".repeat(255)],
      ["字".repeat(256), "字".repeat(85)],
      ["é".repeat(255), "é".repeat(127)],
      ["😀".repeat(130), "😀".repeat(63)],
      ["a".repeat(254) + "字", "a".repeat(254)],
      ["a".repeat(253) + "字", "a".repeat(253)],
      ["a".repeat(252) + "字", "a".repeat(252) + "字"],
    ];
    for (const [raw, expected] of cases) {
      const cut = sanitizeFilename(raw);
      expect(cut, `${Array.from(raw).length} 码点`).toBe(expected);
      expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(FILENAME_MAX_BYTES);
      expect(raw.startsWith(cut), cut).toBe(true);
    }
    // 不到上限的原样留着；一个字都放不下的名字不会有（最小的码点 1 字节）。
    expect(sanitizeFilename("报表-第1期.xlsx")).toBe("报表-第1期.xlsx");
    expect(truncateUtf8("字", 2)).toBe("");
  });

  it("中间的点、普通的点留着", () => {
    expect(sanitizeFilename("a..b.pdf")).toBe("a..b.pdf");
    expect(sanitizeFilename(".hidden")).toBe(".hidden");
  });

  it("平台保留的子目录名 .nexus 不给上传的文件用（不分大小写、尾部的点不算；2026-12-03 审查 D-01）", () => {
    for (const raw of [".nexus", ".NEXUS", ".Nexus", ".nexus...", " .nexus "]) {
      expect(sanitizeFilename(raw), JSON.stringify(raw)).toBe(FALLBACK_NAME);
    }
    for (const raw of [".nexus", ".NEXUS", ".Nexus", ".nexus..."]) {
      expect(isReservedName(raw), JSON.stringify(raw)).toBe(true);
    }
    for (const raw of ["request.json", ".nexus2", "a.nexus", "nexus"]) {
      expect(sanitizeFilename(raw), raw).toBe(raw);
      expect(isReservedName(raw), raw).toBe(false);
    }
  });

  it("Windows 上 .nexus 的短名 NEXUS~1 这一族也不给上传的文件用（nexus~ 后面跟数字，不分大小写、尾部的点不算；2026-12-04 审查复核新出的问题 1）", () => {
    for (const raw of ["NEXUS~1", "nexus~1", "Nexus~2", "NEXUS~1.", " nexus~10 "]) {
      expect(sanitizeFilename(raw), JSON.stringify(raw)).toBe(FALLBACK_NAME);
    }
    for (const raw of ["NEXUS~1", "nexus~1", "Nexus~2", "NEXUS~1."]) {
      expect(isReservedName(raw), JSON.stringify(raw)).toBe(true);
    }
    // 不是这个短名的不动：NEXUS、.nexus~1、nexus~a、nexus~、anexus~1、NEXUS~1.txt 都是普通名字
    //（本机系统盘实测：目录自己是 NEXUS~1 时，这些名字各是各的文件）。
    for (const raw of [
      "NEXUS",
      ".nexus~1",
      "nexus~a",
      "nexus~",
      "anexus~1",
      "nexus1",
      "NEXUS~1.txt",
    ]) {
      expect(sanitizeFilename(raw), raw).toBe(raw);
      expect(isReservedName(raw), raw).toBe(false);
    }
  });
});

describe("路径", () => {
  const id = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const sid = "0123456789abcdef0123456789abcdef";

  it("都在暂存根下，由编号和文件名拼出来；请求体文件在平台自己的子目录 .nexus 里，不和上传的文件同一层", () => {
    expect(jobDir("/root", id)).toStrictEqual(expect.stringContaining(`${id}`));
    expect(jobFile("/root", id, "a/b.pdf")).toContain("b.pdf");
    expect(jobFile("/root", id, "a/b.pdf").replace(/\\/g, "/").endsWith(`${id}/b.pdf`)).toBe(true);
    expect(requestFile("/root", id).replace(/\\/g, "/").endsWith(`${id}/.nexus/request.json`)).toBe(
      true,
    );
    expect(
      jobFile("/root", id, "request.json").replace(/\\/g, "/").endsWith(`${id}/request.json`),
    ).toBe(true);
    expect(sessionDataFile("/root", sid).endsWith("data")).toBe(true);
    expect(sessionDir("/root", sid)).toContain(sid);
  });

  it("编号不合成式就抛：拼不出暂存根以外的位置", () => {
    expect(() => jobDir("/root", "../../etc")).toThrow("工单编号");
    expect(() => sessionDir("/root", "../x")).toThrow("会话编号");
    expect(isSessionId(sid)).toBe(true);
    expect(isSessionId("nothex")).toBe(false);
  });

  it("文件名净化过再拼：带分隔符的名字进不了子目录", () => {
    expect(jobFile("/root", id, "x/../../y")).toBe(jobFile("/root", id, "y"));
  });
});
