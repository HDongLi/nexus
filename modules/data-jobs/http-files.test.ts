import { describe, expect, it } from "vitest";
import { CHUNK_BYTES, contentDisposition, contentRange, parseRange } from "./http-files.ts";

/**
 * 取件的纯函数（规格 DJ-31、DJ-32）：Range 的五种写法加越界，表驱动；Content-Disposition 两种文件名的拼法。不碰数据库。
 */

describe("Range 的解析（规格 DJ-31）", () => {
  const total = 1000;
  it("bytes=start- 是从 start 到末尾", () => {
    expect(parseRange("bytes=0-", total)).toEqual({ kind: "range", start: 0, end: 999 });
    expect(parseRange("bytes=500-", total)).toEqual({ kind: "range", start: 500, end: 999 });
  });
  it("bytes=start-end 是 start 到 end，含 end；end 超过总长按总长截", () => {
    expect(parseRange("bytes=100-199", total)).toEqual({ kind: "range", start: 100, end: 199 });
    expect(parseRange("bytes=100-5000", total)).toEqual({ kind: "range", start: 100, end: 999 });
  });
  it("起点不小于总长是越界；正好等于总长也越界", () => {
    expect(parseRange("bytes=1000-", total)).toEqual({ kind: "unsatisfiable" });
    expect(parseRange("bytes=2000-3000", total)).toEqual({ kind: "unsatisfiable" });
  });
  it("别的写法当没给：不是 bytes 单位、后缀写法、多个区间、不成对的、没给", () => {
    expect(parseRange(undefined, total)).toEqual({ kind: "none" });
    expect(parseRange("bytes=abc", total)).toEqual({ kind: "none" });
    expect(parseRange("bytes=-100", total)).toEqual({ kind: "none" });
    expect(parseRange("bytes=0-10,20-30", total)).toEqual({ kind: "none" });
    expect(parseRange("items=0-10", total)).toEqual({ kind: "none" });
    expect(parseRange("bytes=10-5", total)).toEqual({ kind: "none" });
  });
  it("end 比起点小当没给；两头都是数字且 end 等于 start 是一个字节", () => {
    expect(parseRange("bytes=10-9", total)).toEqual({ kind: "none" });
    expect(parseRange("bytes=10-10", total)).toEqual({ kind: "range", start: 10, end: 10 });
  });
  it("一块至多 64 KiB", () => {
    expect(CHUNK_BYTES).toBe(64 * 1024);
  });
});

describe("Content-Disposition（规格 DJ-32，RFC 5987）", () => {
  it("ASCII 的名字：两个文件名都在、解出来都是原名", () => {
    const header = contentDisposition("report.pdf");
    expect(header).toBe(`attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`);
  });
  it("中文名：兜底是下划线，filename* 是百分号编码的 UTF-8，解出来是原名", () => {
    const header = contentDisposition("季度报表.xlsx");
    expect(header).toContain(`filename="____.xlsx"`);
    const encoded = /filename\*=UTF-8''([^;]+)/.exec(header)?.[1] ?? "";
    expect(decodeURIComponent(encoded)).toBe("季度报表.xlsx");
  });
  it("引号、反斜杠进不了 ASCII 兜底；attr-char 之外的 ' ( ) * 也编掉", () => {
    const header = contentDisposition('a"b\\c(1).pdf');
    expect(header).toContain(`filename="a_b_c(1).pdf"`);
    expect(header).toContain("a%22b%5Cc%281%29.pdf");
  });
  it("Content-Range 的写法", () => {
    expect(contentRange(100, 199, 1000)).toBe("bytes 100-199/1000");
  });
});
