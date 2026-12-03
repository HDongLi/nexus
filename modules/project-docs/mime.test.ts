import { describe, expect, it } from "vitest";
import { extensionOf, mimeTypeOf, OCTET_STREAM } from "./mime.ts";

/** 类型表（设计 10「MIME 类型」）：按文件名的扩展名（小写）查，查不出是 application/octet-stream。 */
describe("按文件名猜类型", () => {
  it("表里的几十项", () => {
    const table: Array<[string, string]> = [
      ["a.txt", "text/plain"],
      ["说明.md", "text/markdown"],
      ["data.csv", "text/csv"],
      ["x.json", "application/json"],
      ["x.yaml", "application/yaml"],
      ["x.XML", "application/xml"],
      ["报.pdf", "application/pdf"],
      ["表.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ["图.png", "image/png"],
      ["PHOTO.JPG", "image/jpeg"],
      ["icon.svg", "image/svg+xml"],
      ["包.zip", "application/zip"],
      ["data.tar.gz", "application/gzip"],
      ["clip.mp4", "video/mp4"],
      ["index.html", "text/html"],
      ["app.js", "text/javascript"],
      ["run.py", "text/x-python"],
    ];
    for (const [name, type] of table) expect(mimeTypeOf(name), name).toBe(type);
  });

  it("查不出的是 application/octet-stream：没有扩展名、点在第一个字符、点在末尾、表里没有的", () => {
    for (const name of ["README", ".env", "archive.", "x.unknownext", "报"]) {
      expect(mimeTypeOf(name), name).toBe(OCTET_STREAM);
    }
    expect(OCTET_STREAM).toBe("application/octet-stream");
  });

  it("扩展名的切法", () => {
    expect(extensionOf("a.tar.gz")).toBe(".gz");
    expect(extensionOf(".env")).toBe("");
    expect(extensionOf("A.TXT")).toBe(".txt");
  });
});
