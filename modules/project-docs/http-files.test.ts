import { describe, expect, it } from "vitest";
import { asciiFallbackName, contentDisposition, declaredLength } from "./http-files.ts";

/** 回文件时两个头的拼法（规格 PD-33；设计 10「下载」）。不碰盘。 */
describe("Content-Disposition", () => {
  it("中文名：ASCII 兜底只剩扩展名，filename* 是百分号编码的原名", () => {
    expect(contentDisposition("报.pdf")).toBe(
      `attachment; filename=".pdf"; filename*=UTF-8''%E6%8A%A5.pdf`,
    );
    expect(contentDisposition("说明")).toBe(
      `attachment; filename="download"; filename*=UTF-8''%E8%AF%B4%E6%98%8E`,
    );
  });

  it("带引号、反斜杠的：兜底名里换成下划线；百分号编码照样把它们编掉", () => {
    expect(asciiFallbackName('a"b\\c.txt')).toBe("a_b_c.txt");
    const header = contentDisposition('a"b.txt');
    expect(header.startsWith('attachment; filename="a_b.txt"; filename*=')).toBe(true);
    expect(header).not.toContain('a"b');
    expect(decode(header)).toBe('a"b.txt');
  });

  it("attr-char 之外的都编掉（encodeURIComponent 留着的 ' ( ) * 也在内；! 是 attr-char，留着）；空格编成 %20", () => {
    const header = contentDisposition("a b!'()*~_-.txt");
    expect(header).toContain("a%20b!%27%28%29%2A~_-.txt");
    expect(decode(header)).toBe("a b!'()*~_-.txt");
  });

  it("只剩可见 ASCII 兜底为空的名字用 download；控制字符不进头", () => {
    expect(asciiFallbackName("😀")).toBe("download");
    expect(asciiFallbackName("a\u0007b")).toBe("ab");
  });
});

function decode(header: string): string {
  const encoded = /filename\*=UTF-8''([^;]*)$/.exec(header)?.[1] ?? "";
  return decodeURIComponent(encoded);
}

describe("Content-Length 头", () => {
  it("给了就是数；没给、不是整数、负数、越界都回 undefined", () => {
    expect(declaredLength("1025")).toBe(1025);
    expect(declaredLength(" 7 ")).toBe(7);
    expect(declaredLength("0")).toBe(0);
    for (const bad of [undefined, "", "abc", "-1", "1.5", "1e3", "9007199254740992"]) {
      expect(declaredLength(bad), String(bad)).toBeUndefined();
    }
  });
});
