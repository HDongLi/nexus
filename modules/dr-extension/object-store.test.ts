import { describe, expect, it } from "vitest";
import {
  artifactObjectKey,
  isSafeObjectKey,
  latestPointerObjectKey,
  runManifestObjectKey,
  targetFingerprintOf,
} from "./object-store.ts";

describe("对象存储纯函数与安全对象键（规格 DR-08、DR-12）", () => {
  it("生成非密钥目标指纹与三类规范对象键", () => {
    expect(
      targetFingerprintOf({
        provider: "cos",
        bucket: "dr-bucket-1",
        region: "ap-shanghai",
        prefix: "prod/dr",
      }),
    ).toBe("cos:dr-bucket-1:ap-shanghai:prod/dr");

    expect(artifactObjectKey("nexus-dr", "p-1", "b-1", "app-20261207.db.gz")).toBe(
      "nexus-dr/artifacts/p-1/b-1/app-20261207.db.gz",
    );
    expect(
      runManifestObjectKey(
        "nexus-dr",
        new Date("2026-12-07T04:05:06.000Z"),
        "11111111-2222-4333-8444-555555555555",
      ),
    ).toBe("nexus-dr/runs/20261207T040506Z-11111111/manifest.json");
    expect(latestPointerObjectKey("nexus-dr")).toBe("nexus-dr/latest.json");
  });

  it("拦截路径穿越、双斜杠、首尾斜杠与非法字符", () => {
    expect(isSafeObjectKey("nexus-dr/artifacts/a/b/file.tar.gz")).toBe(true);
    for (const bad of [
      "",
      "/leading/slash",
      "trailing/slash/",
      "double//slash",
      "prefix/../escape",
      "prefix/./dot",
      "has space/file.bin",
      "bad\nchar",
    ]) {
      expect(isSafeObjectKey(bad), bad).toBe(false);
    }
    expect(() => artifactObjectKey("nexus-dr", "p1", "b1", "../evil.bin")).toThrow();
  });
});
