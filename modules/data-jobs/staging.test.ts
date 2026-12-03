import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXPORT_NAME,
  FALLBACK_NAME,
  FILENAME_MAX_CODEPOINTS,
  isSessionId,
  jobDir,
  jobFile,
  requestFile,
  sanitizeFilename,
  sessionDataFile,
  sessionDir,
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

  it("256 个字符截到 255 个码点（一个四字节字符算一个）", () => {
    const long = "字".repeat(256);
    const cut = sanitizeFilename(long);
    expect(Array.from(cut)).toHaveLength(FILENAME_MAX_CODEPOINTS);
    expect(cut).toBe("字".repeat(255));
  });

  it("中间的点、普通的点留着", () => {
    expect(sanitizeFilename("a..b.pdf")).toBe("a..b.pdf");
    expect(sanitizeFilename(".hidden")).toBe(".hidden");
  });
});

describe("路径", () => {
  const id = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const sid = "0123456789abcdef0123456789abcdef";

  it("都在暂存根下，由编号和文件名拼出来", () => {
    expect(jobDir("/root", id)).toStrictEqual(expect.stringContaining(`${id}`));
    expect(jobFile("/root", id, "a/b.pdf")).toContain("b.pdf");
    expect(jobFile("/root", id, "a/b.pdf").replace(/\\/g, "/").endsWith(`${id}/b.pdf`)).toBe(true);
    expect(requestFile("/root", id).endsWith("request.json")).toBe(true);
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
