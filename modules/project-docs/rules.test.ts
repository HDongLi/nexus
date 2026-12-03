import { describe, expect, it } from "vitest";
import {
  codePointLength,
  NAME_MAX_CODE_POINTS,
  normalizeEntryPath,
  normalizeName,
  normalizeRelativePath,
  uniqueNameCandidates,
} from "./rules.ts";

/**
 * 路径墙的三个纯函数（规格 PD-07、PD-08、PD-09 的验收列；设计 10「三个纯函数」的样本表，2026-12-03 T-0091）。表驱动，不碰库。
 */

describe("相对路径的规则（规格 PD-07）", () => {
  it("通过的样本：归一之后的值", () => {
    const accepted: Array<[string, string]> = [
      ["资料包/子/a.pdf", "资料包/子/a.pdf"],
      ["x\\y.zip", "x/y.zip"],
      ["资料包/", "资料包"],
      ["资料包//", "资料包"],
      ["a", "a"],
      [".env", ".env"],
      ["a/.hidden/b", "a/.hidden/b"],
      ["..foo", "..foo"],
      ["a/..b/c", "a/..b/c"],
    ];
    for (const [raw, path] of accepted) {
      expect(normalizeRelativePath(raw), raw).toEqual({ ok: true, path });
    }
  });

  it("不通过的样本（只去尾部的斜杠，以 / 开头回绝——设计 10 裁决 7）", () => {
    const rejected = [
      "../escape.zip",
      "a/../../b",
      "",
      "/a",
      "/a/",
      "/",
      "a//b",
      ".",
      "./",
      "a/./b",
      "..",
      "a/../b",
      "a\\..\\b",
      "\\\\server\\share",
    ];
    for (const raw of rejected)
      expect(normalizeRelativePath(raw), JSON.stringify(raw)).toEqual({ ok: false });
  });

  it("任一段含控制字符就不通过（2026-12-03 审查 D-01：带 NUL 的路径原先回 500）", () => {
    for (const raw of [
      "a\u0000b",
      "\u0000",
      "b.txt\u0000",
      "\u0000/b.txt",
      "a\tb",
      "a\nb/c",
      "a\u0001b",
      "a\u007fb",
      "a/b\u0000c/d",
    ])
      expect(normalizeRelativePath(raw), JSON.stringify(raw)).toEqual({ ok: false });
  });
});

describe("名字的规则（规格 PD-08）", () => {
  it("通过的样本：存下去的是去掉首尾空白之后的值", () => {
    const accepted: Array<[string, string]> = [
      ["归档", "归档"],
      ["a b.txt", "a b.txt"],
      [" x.txt ", "x.txt"],
      [".env", ".env"],
      ["a".repeat(255), "a".repeat(255)],
      ["😀", "😀"],
      ["..foo", "..foo"],
      // 保留字符之外的标点照收：撇号、分号、逗号、括号、方括号在三种平台的文件系统上都合法
      ["it's;ok,txt", "it's;ok,txt"],
      ["报 (1).pdf", "报 (1).pdf"],
      ["a[b]{c}$d&e!f#g%h+i=j@k^l_m~n.txt", "a[b]{c}$d&e!f#g%h+i=j@k^l_m~n.txt"],
    ];
    for (const [raw, name] of accepted) {
      expect(normalizeName(raw), JSON.stringify(raw)).toEqual({ ok: true, name });
    }
  });

  it("不通过的样本", () => {
    const rejected = [
      ".",
      "..",
      "",
      "   ",
      "a/b",
      "a\\b",
      "a\nb",
      "a\tb",
      "a\u0000b",
      "a".repeat(256),
      "a".repeat(254) + "😀😀",
    ];
    for (const raw of rejected)
      expect(normalizeName(raw), JSON.stringify(raw)).toEqual({ ok: false });
  });

  it("含文件系统保留字符的七个各不通过（2026-12-03 勘误：Windows 上冒号会建出备用数据流）", () => {
    for (const reserved of [":", "<", ">", '"', "|", "?", "*"]) {
      for (const raw of [`a${reserved}b`, `${reserved}ab`, `ab${reserved}`, `报${reserved}.pdf`])
        expect(normalizeName(raw), JSON.stringify(raw)).toEqual({ ok: false });
    }
    // 冒号只在中间也算：`a:b.txt`
    expect(normalizeName("a:b.txt")).toEqual({ ok: false });
  });

  it("长度按码点数：一个四字节字符算一个", () => {
    expect(codePointLength("😀")).toBe(1);
    expect(codePointLength("aé")).toBe(2);
    expect(normalizeName("😀".repeat(255))).toEqual({ ok: true, name: "😀".repeat(255) });
    expect(normalizeName("😀".repeat(256))).toEqual({ ok: false });
    expect(NAME_MAX_CODE_POINTS).toBe(255);
  });
});

describe("撞名后的新名字（规格 PD-09）", () => {
  it("主名加「 (N)」再接原来的扩展名，N 从 1 到 999", () => {
    expect(uniqueNameCandidates("报.pdf").slice(0, 3)).toEqual([
      "报 (1).pdf",
      "报 (2).pdf",
      "报 (3).pdf",
    ]);
    expect(uniqueNameCandidates("报.pdf").at(-1)).toBe("报 (999).pdf");
    expect(uniqueNameCandidates("报.pdf")).toHaveLength(999);
    expect(uniqueNameCandidates("说明").slice(0, 2)).toEqual(["说明 (1)", "说明 (2)"]);
    expect(uniqueNameCandidates("说明").at(-1)).toBe("说明 (999)");
    // 嵌了点的名字只认最后一个点；候选名字本身再撞，还是只认最后一个点
    expect(uniqueNameCandidates("报 (1).pdf").slice(0, 1)).toEqual(["报 (1) (1).pdf"]);
    expect(uniqueNameCandidates("archive.tar.gz").slice(0, 1)).toEqual(["archive.tar (1).gz"]);
  });

  it("没有扩展名的：点在第一个字符的不算扩展名", () => {
    expect(uniqueNameCandidates(".env").slice(0, 1)).toEqual([".env (1)"]);
    expect(uniqueNameCandidates(".env").at(-1)).toBe(".env (999)");
    expect(uniqueNameCandidates("trailing.")[0]).toBe("trailing (1).");
  });

  it("加完超过 255 个码点的候选不列", () => {
    const long = "a".repeat(251); // 「 (1)」到「 (9)」4 个码点：恰好 255；「 (10)」起 5 个码点：越界
    const listed = uniqueNameCandidates(long);
    expect(listed).toHaveLength(9);
    expect(listed[0]).toBe("a".repeat(251) + " (1)");
    expect(listed.at(-1)).toBe("a".repeat(251) + " (9)");
    const edge = "a".repeat(248); // 「 (999)」7 个码点：恰好 255
    expect(uniqueNameCandidates(edge)).toHaveLength(999);
    expect(uniqueNameCandidates("a".repeat(255))).toEqual([]);
  });
});

describe("要落到盘上的条目的路径：整条过 PD-07，最后一段过 PD-08", () => {
  it("通过的：最后一段去掉首尾空白", () => {
    expect(normalizeEntryPath("资料包/ 子 /a.pdf ")).toEqual({
      ok: true,
      path: "资料包/ 子 /a.pdf",
    });
    expect(normalizeEntryPath("x\\ y.txt ")).toEqual({ ok: true, path: "x/y.txt" });
    expect(normalizeEntryPath("a/")).toEqual({ ok: true, path: "a" });
  });

  it("不通过的：整条不合 PD-07，或最后一段不合 PD-08（中间的段只查 PD-07）", () => {
    for (const raw of ["../a", "/a", "a//b", "", ".", "a\u0000/b"])
      expect(normalizeEntryPath(raw), raw).toEqual({ ok: false });
    for (const raw of ["a/..", "a/.", "a/ ", "a/" + "b".repeat(256), "a/b:c", "a/b?c"])
      expect(normalizeEntryPath(raw), raw).toEqual({ ok: false });
    expect(normalizeEntryPath(" /a/b.txt")).toEqual({ ok: true, path: " /a/b.txt" });
  });
});
