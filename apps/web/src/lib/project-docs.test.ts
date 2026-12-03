import { describe, expect, it } from "vitest";
import type { Outcome } from "./api.ts";
import {
  abandonReason,
  collectUploads,
  compareCodePoints,
  compareEntries,
  docPathAncestors,
  docsKeys,
  downloadUrl,
  isTextDoc,
  joinDocPath,
  lineEndingNote,
  nameOf,
  normalizeDocText,
  parentOf,
  patchedEntry,
  relativePathOf,
  relocatedEntry,
  restoreDocLineEndings,
  rootMissingAsEmpty,
  uploadPercent,
  upsertEntry,
  withoutEntry,
  type DocEntry,
  type DocEntryList,
} from "./project-docs.ts";

const entry = (patch: Partial<DocEntry> = {}): DocEntry => ({
  path: "a.txt",
  name: "a.txt",
  kind: "file",
  size: 3,
  modifiedAt: "2026-12-03T00:00:00.000Z",
  mimeType: "text/plain",
  hasChildren: false,
  ...patch,
});

describe("下载直链（设计 10「下载」，规格 PD-33）", () => {
  it("地址是第九条路由，路径按查询串编码", () => {
    expect(downloadUrl("p-1", "报.pdf")).toBe(
      "/api/v1/projects/p-1/docs/download?path=%E6%8A%A5.pdf",
    );
  });

  it("中文名、空格、斜杠都过百分号编码，解码回来就是原路径", () => {
    const path = "资料包/2026 年/报 告 (1).pdf";
    const url = downloadUrl("p-1", path);
    const query = new URL(url, "http://example.invalid").searchParams;
    expect(query.get("path")).toBe(path);
  });

  it("工程编号也编码", () => {
    expect(downloadUrl("a/b", "x.txt").startsWith("/api/v1/projects/a%2Fb/docs/download?")).toBe(
      true,
    );
  });
});

describe("哪些类型算文本（设计 10「看和改文本」）", () => {
  it.each([
    ["text/plain", true],
    ["text/markdown", true],
    ["text/csv", true],
    ["application/json", true],
    ["application/x-ndjson", true],
    ["application/xml", true],
    ["application/yaml", true],
    ["application/sql", true],
    ["application/pdf", false],
    ["application/octet-stream", false],
    ["image/png", false],
    ["", false],
  ])("%s → %s", (mimeType, expected) => {
    expect(isTextDoc(mimeType)).toBe(expected);
  });
});

describe("文本的换行（规格 PD-34、PD-35：换行原样）", () => {
  // 2026-12-03 用 Chromium 实测：textarea 的 value 把换行一律归一成 LF。两个函数围着这个事实。
  // U+FEFF（UTF-8 的 BOM）写成码位：源码里一个看不见的字符，读的人看不出来。
  const BOM = String.fromCodePoint(0xfeff);
  it("normalizeDocText：CRLF、CR 都当成 LF", () => {
    expect(normalizeDocText("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
    expect(normalizeDocText(`${BOM}第一行\r\n第二行`)).toBe(`${BOM}第一行\n第二行`);
  });

  it("restoreDocLineEndings：原文件是 CRLF 的写回 CRLF，是 LF 的写回 LF", () => {
    const crlfOriginal = "第一行\r\n第二行\r\n";
    expect(restoreDocLineEndings("第一行\n第二行\n第三行\n", crlfOriginal)).toBe(
      "第一行\r\n第二行\r\n第三行\r\n",
    );
    expect(restoreDocLineEndings("第一行\n第二行\n", "第一行\n第二行\n")).toBe("第一行\n第二行\n");
  });

  it("原文件是空的（新建的 0 字节文件）：按 LF 写", () => {
    expect(restoreDocLineEndings("a\nb", "")).toBe("a\nb");
  });

  it("一个 CRLF 文件读进多行框再原样保存：盘上一个字节不变", () => {
    const original = "甲\r\n乙\r\n";
    const whatTheTextareaShows = normalizeDocText(original);
    expect(whatTheTextareaShows).not.toBe(original);
    expect(restoreDocLineEndings(whatTheTextareaShows, original)).toBe(original);
  });

  it("BOM 留在正文的开头跟着回去", () => {
    const original = `${BOM}{\r\n  "a": 1\r\n}`;
    const round = restoreDocLineEndings(normalizeDocText(original), original);
    expect(round).toBe(original);
    expect(round.startsWith(BOM)).toBe(true);
  });
});

describe("换行经页面保存后会不会变样（规格 PD-34、PD-35 的勘误，2026-12-04 审查 D-05）", () => {
  const crlf = "这个文件里的换行符混用，保存后会统一成 CRLF。";
  const lf = "这个文件里的换行符混用，保存后会统一成 LF。";
  const cases: ReadonlyArray<[string, string, string | null]> = [
    ["没有换行", "abc", null],
    ["只有 LF", "a\nb\n", null],
    ["只有 CRLF", "a\r\nb\r\n", null],
    ["CRLF 在前、LF 在后", "甲\r\n乙\n丙\r\n", crlf],
    ["LF 在前、CRLF 在后", "甲\n乙\r\n丙\n", crlf],
    ["三种都有", "a\r\nb\nc\rd", crlf],
    ["只有回车（CR）", "a\rb\r", "这个文件用的是只有回车的换行，保存后会统一成 LF。"],
    ["回车和 LF 混用、没有 CRLF", "a\rb\nc\n", lf],
  ];
  it.each(cases)("%s：%j → %s", (_name, text, note) => {
    expect(lineEndingNote(text)).toBe(note);
  });

  it("说的那一句和 restoreDocLineEndings 真写回去的是同一种", () => {
    for (const text of ["甲\r\n乙\n丙\r\n", "a\rb\r", "a\rb\nc\n"]) {
      const saved = restoreDocLineEndings(normalizeDocText(`${text}丁\n`), text);
      const said = lineEndingNote(text);
      expect(said).not.toBeNull();
      expect(saved.includes("\r\n")).toBe(said?.includes("CRLF") ?? false);
    }
  });
});

describe("路径小工具", () => {
  it.each([
    ["", "a", "a"],
    ["资料包", "a.pdf", "资料包/a.pdf"],
    ["资料包/2026", "报.pdf", "资料包/2026/报.pdf"],
  ])("joinDocPath(%j, %j) = %j", (dir, name, expected) => {
    expect(joinDocPath(dir, name)).toBe(expected);
  });

  it.each([
    ["", ""],
    ["a", ""],
    ["资料包/2026/报.pdf", "资料包/2026"],
  ])("parentOf(%j) = %j", (path, expected) => {
    expect(parentOf(path)).toBe(expected);
  });

  it.each([
    ["", ""],
    ["a.txt", "a.txt"],
    ["资料包/报.pdf", "报.pdf"],
  ])("nameOf(%j) = %j", (path, expected) => {
    expect(nameOf(path)).toBe(expected);
  });

  it("面包屑的各级：从顶层到它自己，文档根不列", () => {
    expect(docPathAncestors("")).toEqual([]);
    expect(docPathAncestors("资料包/2026/Q1")).toEqual(["资料包", "资料包/2026", "资料包/2026/Q1"]);
  });

  it("相对路径：反斜杠当斜杠，去首尾的斜杠；中间的空段留给服务器拒", () => {
    expect(relativePathOf("pack\\inner\\a.txt")).toBe("pack/inner/a.txt");
    expect(relativePathOf("/leading/")).toBe("leading");
    expect(relativePathOf("a//b")).toBe("a//b");
  });
});

describe("条目的次序和缓存里的增删（规格 PD-25）", () => {
  it("按码点比大小：代理对上也和码点次序一致", () => {
    expect(compareCodePoints("a", "b")).toBeLessThan(0);
    expect(compareCodePoints("b", "a")).toBeGreaterThan(0);
    expect(compareCodePoints("a", "a")).toBe(0);
    expect(compareCodePoints("a", "ab")).toBeLessThan(0);
    expect(compareCodePoints("\u{10000}", "￿")).toBeGreaterThan(0);
  });

  it("文件夹在前，各组不分大小写排（按小写后的码点），相同再按原名", () => {
    const sorted = [
      entry({ path: "b.txt", name: "b.txt" }),
      entry({ path: "Z", name: "Z", kind: "directory", size: 0, mimeType: "" }),
      entry({ path: "a.txt", name: "a.txt" }),
      entry({ path: "A.txt", name: "A.txt" }),
      entry({ path: "a.pdf", name: "a.pdf" }),
    ].sort(compareEntries);
    // a.pdf 在 A.txt 之前：小写后比到第四个字符 p < t；A.txt 在 a.txt 之前：小写后相同，按原名。
    expect(sorted.map((item) => item.name)).toEqual(["Z", "a.pdf", "A.txt", "a.txt", "b.txt"]);
  });

  it("upsertEntry：已有的原位换，新的按次序插", () => {
    const base = [entry({ path: "a.txt", name: "a.txt" }), entry({ path: "c.txt", name: "c.txt" })];
    const next = upsertEntry(base, entry({ path: "b.txt", name: "b.txt", size: 9 }));
    expect(next.map((item) => item.name)).toEqual(["a.txt", "b.txt", "c.txt"]);
    const replaced = upsertEntry(next, entry({ path: "b.txt", name: "b.txt", size: 10 }));
    expect(replaced.find((item) => item.name === "b.txt")?.size).toBe(10);
    expect(replaced).toHaveLength(3);
  });

  it("withoutEntry 摘掉一条；不在清单里就什么都不变", () => {
    const base = [entry({ path: "a", name: "a" }), entry({ path: "b", name: "b" })];
    expect(withoutEntry(base, "a").map((item) => item.path)).toEqual(["b"]);
    expect(withoutEntry(base, "zzz")).toEqual(base);
  });

  it("relocatedEntry：旧路径的摘掉、新位置的接上（改名、移动、复制都走它）", () => {
    const base = [entry({ path: "旧.txt", name: "旧.txt" })];
    const moved = relocatedEntry(base, "旧.txt", entry({ path: "新.txt", name: "新.txt" }));
    expect(moved.map((item) => item.path)).toEqual(["新.txt"]);
    const copied = relocatedEntry(
      base,
      "别处/旧.txt",
      entry({ path: "别处/旧.txt", name: "旧.txt" }),
    );
    // 两行名字一样，次序稳定：原有的在前。
    expect(copied.map((item) => item.path)).toEqual(["旧.txt", "别处/旧.txt"]);
  });

  it("patchedEntry 只改那一个键", () => {
    const base = [entry({ path: "f", name: "f", kind: "directory" })];
    const next = patchedEntry(base, "f", { hasChildren: true });
    expect(next[0]?.hasChildren).toBe(true);
    expect(next[0]?.kind).toBe("directory");
    expect(patchedEntry(base, "g", { hasChildren: true })).toEqual(base);
  });
});

describe("收集上传（规格 PD-51，设计 10 裁决 6）", () => {
  const picked = (name: string, relative: string, size: number): File => {
    const file = new File([new Uint8Array(size)], name);
    Object.defineProperty(file, "webkitRelativePath", { value: relative });
    return file;
  };

  it("拖进来的文件只有名字，落在当前目录下，按相对路径排队", () => {
    const files = [picked("b.txt", "", 2), picked("a.txt", "", 1)];
    expect(collectUploads(files, "资料包")).toEqual([
      { path: "资料包/a.txt", size: 1, source: files[1] },
      { path: "资料包/b.txt", size: 2, source: files[0] },
    ]);
  });

  it("选文件夹给的文件带相对路径，目录结构保持；在文档根下不加前缀", () => {
    const files = [picked("a.txt", "外层/中层/内层/a.txt", 1)];
    expect(collectUploads(files, "")[0]?.path).toBe("外层/中层/内层/a.txt");
    expect(collectUploads(files, "目标")[0]?.path).toBe("目标/外层/中层/内层/a.txt");
  });

  it("名字是空的（过不了路径墙的）不收", () => {
    expect(collectUploads([picked("", "", 0)], "")).toEqual([]);
  });
});

describe("进度和放弃的原因", () => {
  it.each([
    [10, 0, 0],
    [10, 5, 50],
    [10, 10, 100],
    [3, 2, 66],
    [0, 0, 0],
    [10, 12, 100],
  ])("%i 字节传了 %i → %i%", (size, sent, expected) => {
    expect(uploadPercent({ size, sent })).toBe(expected);
  });

  it("放弃的原因至多 200 个码点", () => {
    const long = "字".repeat(300);
    const reason = abandonReason({ title: "失败", detail: long });
    expect(Array.from(reason)).toHaveLength(200);
    expect(reason.startsWith("失败：")).toBe(true);
  });
});

describe("查询键", () => {
  it("都挂在本工程的根键下，作废时按前缀一网打尽；别的工程的不受牵连", () => {
    const root = docsKeys.root("p1");
    for (const key of [
      docsKeys.location("p1"),
      docsKeys.entries("p1", "a"),
      docsKeys.tree("p1", ""),
      docsKeys.search("p1", "词"),
    ]) {
      expect(key.slice(0, 2)).toEqual(root);
    }
    expect(docsKeys.entries("p1", "a")).not.toEqual(docsKeys.entries("p1", "b"));
    expect(docsKeys.entries("p1", "a").slice(0, 2)).not.toEqual(docsKeys.root("p2"));
  });

  it("条目区和树的查询各是一个前缀，位置和搜索不在里面", () => {
    const [entries, tree] = docsKeys.listing("p1");
    expect(docsKeys.entries("p1", "x").slice(0, entries?.length)).toEqual(entries);
    expect(docsKeys.tree("p1", "x").slice(0, tree?.length)).toEqual(tree);
    expect(docsKeys.location("p1").slice(0, 3)).not.toEqual(entries);
    expect(docsKeys.search("p1", "x").slice(0, 3)).not.toEqual(entries);
  });

  it("搜索结果也是清单的一份：改动之后和条目区、树一起作废（规格 PD-55 在搜索视图下也成立；2026-12-04 审查 D-01）", () => {
    const listing = docsKeys.listing("p1");
    expect(listing).toHaveLength(3);
    const search = listing[2];
    expect(search).toEqual(docsKeys.search("p1", "词").slice(0, 3));
    expect(search).not.toEqual(listing[0]);
    expect(search).not.toEqual(listing[1]);
    expect(docsKeys.location("p1").slice(0, search?.length ?? 0)).not.toEqual(search);
  });
});

describe("文档根的 404 是空态不是失败（设计 10「落点」，规格 PD-06）", () => {
  const missing = <T>(): Outcome<T> => ({
    ok: false,
    failure: { status: 404, code: "not_found", message: "", requestId: "r-1" },
    details: {},
  });
  const empty: DocEntryList = { entries: [], truncated: false };

  it("文档根回 404（工程目录还没建出来）：当成空清单", () => {
    expect(rootMissingAsEmpty("", missing<DocEntryList>(), empty)).toEqual({
      ok: true,
      data: empty,
    });
  });

  it("别的情况原样交回，是同一个引用", () => {
    const listing: DocEntryList = { entries: [entry()], truncated: false };
    const cases: ReadonlyArray<[string, string, Outcome<DocEntryList> | undefined]> = [
      ["还没取到", "", undefined],
      ["取到了", "", { ok: true, data: listing }],
      ["不是文档根的 404（当前文件夹被清掉，归页面另说）", "资料包", missing<DocEntryList>()],
      [
        "文档根的 500",
        "",
        {
          ok: false,
          failure: { status: 500, code: "internal", message: "", requestId: "r-1" },
          details: {},
        },
      ],
      [
        "文档根、别的 404 码（上传记录没了的那个）",
        "",
        {
          ok: false,
          failure: { status: 404, code: "project_docs_not_found", message: "", requestId: "r-1" },
          details: {},
        },
      ],
    ];
    for (const [why, dir, held] of cases)
      expect(rootMissingAsEmpty(dir, held, empty), why).toBe(held);
  });
});
