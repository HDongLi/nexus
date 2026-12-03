import { describe, expect, it } from "vitest";
import { DEFAULT_TUNING, isFailure, toEntry } from "./shared.ts";
import { fsFamily, sentences, uploadReasons } from "./sentences.ts";

/** 调参的缺省值表（规格「未确定」的初值；设计 10「配置」）、条目的拼法、句子和文件系统报错的归族。不碰数据库。 */
describe("调参的缺省值", () => {
  it("一片 16 MiB、文本 1 MiB、列目录 5000、搜索 200、12 小时、24 小时、60 分钟、2 秒", () => {
    expect(DEFAULT_TUNING).toEqual({
      chunkMaxBytes: 16 * 1024 * 1024,
      textMaxBytes: 1024 * 1024,
      entryLimit: 5000,
      searchLimit: 200,
      uploadIdleMs: 12 * 60 * 60 * 1000,
      recordTtlMs: 24 * 60 * 60 * 1000,
      sweepIntervalMs: 60 * 60 * 1000,
      shutdownWaitMs: 2_000,
    });
  });
});

describe("接口上的条目", () => {
  it("恰好七个键：文件夹的大小是 0、类型是空串；文件的大小来自盘上", () => {
    const at = new Date("2026-12-03T00:00:00.000Z");
    const folder = toEntry("资料包/子", { kind: "directory", size: 4096, modifiedAt: at }, true);
    expect(Object.keys(folder).sort()).toEqual([
      "hasChildren",
      "kind",
      "mimeType",
      "modifiedAt",
      "name",
      "path",
      "size",
    ]);
    expect(folder).toEqual({
      path: "资料包/子",
      name: "子",
      kind: "directory",
      size: 0,
      modifiedAt: at.toISOString(),
      mimeType: "",
      hasChildren: true,
    });
    const file = toEntry("报.pdf", { kind: "file", size: 19, modifiedAt: at }, true);
    expect(file).toMatchObject({
      name: "报.pdf",
      kind: "file",
      size: 19,
      mimeType: "application/pdf",
      hasChildren: false,
    });
  });
});

describe("句子和归族", () => {
  it("带数字的几句", () => {
    expect(sentences.offsetMismatch(6)).toBe("盘上已经有 6 字节，从那里接着传");
    expect(sentences.sizeMismatch(5, 10)).toBe("盘上 5 字节，申报 10 字节");
    expect(sentences.tooLarge(1024)).toBe("超过了上限 1024 字节");
    expect(uploadReasons).toEqual({
      superseded: "被新上传取代",
      idle: "长时间没有动静",
      clientAbandoned: "客户端放弃",
      sizeMismatch: sentences.sizeMismatch,
    });
  });

  it("文件系统的报错归族；不是文件系统报错的归其余", () => {
    const withCode = (code: string): unknown =>
      Object.assign(new Error(`EPERM: operation not permitted, rename 'C:\\x' -> 'C:\\y'`), {
        code,
      });
    expect(fsFamily(withCode("ENOENT"))).toBe("missing");
    expect(fsFamily(withCode("EEXIST"))).toBe("exists");
    expect(fsFamily(withCode("ENOTEMPTY"))).toBe("exists");
    expect(fsFamily(withCode("ENOTDIR"))).toBe("not_dir");
    expect(fsFamily(withCode("ENAMETOOLONG"))).toBe("too_long");
    for (const code of ["EACCES", "EPERM", "EISDIR", "ERR_FS_CP_EEXIST", "UNKNOWN"]) {
      expect(fsFamily(withCode(code)), code).toBe("other");
    }
    expect(fsFamily(new Error("no code"))).toBe("other");
    expect(fsFamily(null)).toBe("other");
  });

  it("isFailure 只认带 error 键的结局；条目带着 kind 不算", () => {
    expect(isFailure({ error: "not_found", message: "x" })).toBe(true);
    expect(isFailure({ kind: "file" })).toBe(false);
    expect(isFailure(null)).toBe(false);
  });
});
