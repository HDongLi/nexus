import { describe, expect, it } from "vitest";
import { matchGitRequest } from "./git-request.ts";

/**
 * Git 端点「请求形状」的匹配（规格 GA-02、GA-03，2026-12-02）：方法、路径、查询串三者都对上才是四条之一，表驱动。
 * 这一道必须在平台这一层挡：`git http-backend` 自己会应哑协议的取文件请求，把 /git/* 整个交给它就违反 GA-03。
 */

const SLUG = "alpha";
const BASE = `/git/${SLUG}.git`;

function match(method: string, path: string, query = ""): ReturnType<typeof matchGitRequest> {
  return matchGitRequest(method, path, new URLSearchParams(query));
}

describe("四条端点各自成立（规格 GA-02）", () => {
  it("info/refs 两个服务、两条服务地址的 POST", () => {
    expect(match("GET", `${BASE}/info/refs`, "service=git-upload-pack")).toEqual({
      kind: "info/refs",
      slug: SLUG,
      service: "git-upload-pack",
    });
    expect(match("GET", `${BASE}/info/refs`, "service=git-receive-pack")).toEqual({
      kind: "info/refs",
      slug: SLUG,
      service: "git-receive-pack",
    });
    expect(match("POST", `${BASE}/git-upload-pack`)).toEqual({
      kind: "service",
      slug: SLUG,
      service: "git-upload-pack",
    });
    expect(match("POST", `${BASE}/git-receive-pack`)).toEqual({
      kind: "service",
      slug: SLUG,
      service: "git-receive-pack",
    });
    // 短名里的数字、连字符都认；大写方法名也认
    expect(match("post", "/git/a-1.git/git-upload-pack")).toEqual({
      kind: "service",
      slug: "a-1",
      service: "git-upload-pack",
    });
  });
});

describe("不是四条之一的都是 undefined（规格 GA-02、GA-03）", () => {
  it("表驱动：路径、方法、查询串各错一样就不认", () => {
    const cases: Array<[string, string, string]> = [
      ["GET", "/git", ""],
      ["GET", "/git/", ""],
      ["GET", `/git/${SLUG}`, ""],
      ["GET", `/git/${SLUG}/info/refs`, "service=git-upload-pack"],
      ["GET", BASE, ""],
      ["GET", `${BASE}/`, ""],
      ["GET", `${BASE}/HEAD`, ""],
      ["GET", `${BASE}/objects/info/packs`, ""],
      ["GET", `${BASE}/objects/`, ""],
      ["GET", `${BASE}/refs/heads/main`, ""],
      ["GET", `${BASE}/info/refs`, ""],
      ["GET", `${BASE}/info/refs`, "service="],
      ["GET", `${BASE}/info/refs`, "service=git-upload-pack&service=git-receive-pack"],
      ["GET", `${BASE}/info/refs`, "service=git-upload-pack&foo=1"],
      ["GET", `${BASE}/info/refs`, "foo=1&service=git-upload-pack"],
      ["GET", `${BASE}/info/refs`, "service=git-upload-pack&service=git-upload-pack"],
      ["POST", `${BASE}/info/refs`, "service=git-upload-pack"],
      ["GET", `${BASE}/git-upload-pack`, ""],
      ["GET", `${BASE}/git-receive-pack`, ""],
      ["POST", `${BASE}/git-upload-pack`, "service=git-upload-pack"],
      ["PUT", `${BASE}/git-upload-pack`, ""],
      ["DELETE", `${BASE}/git-receive-pack`, ""],
      ["GET", `${BASE}/info/refs/`, "service=git-upload-pack"],
      ["GET", `${BASE}/info/refs`, "SERVICE=git-upload-pack"],
      // 短名不合规则的不去查库（规格 GA-02、GA-13）
      ["GET", "/git/Alpha.git/info/refs", "service=git-upload-pack"],
      ["GET", "/git/-lead.git/info/refs", "service=git-upload-pack"],
      ["GET", "/git/a_b.git/info/refs", "service=git-upload-pack"],
      ["GET", "/git/a.b.git/info/refs", "service=git-upload-pack"],
      ["GET", "/git/a%2Fb.git/info/refs", "service=git-upload-pack"],
      ["GET", `/git/${"a".repeat(65)}.git/info/refs`, "service=git-upload-pack"],
      ["GET", "/git/x/a.git/info/refs", "service=git-upload-pack"],
    ];
    for (const [method, path, query] of cases) {
      expect(match(method, path, query), `${method} ${path}?${query}`).toBeUndefined();
    }
  });
});
