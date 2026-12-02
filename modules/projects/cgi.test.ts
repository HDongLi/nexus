import { describe, expect, it } from "vitest";
import { cgiEnv, parseCgiHead } from "./cgi.ts";

/**
 * HTTP 与 CGI 之间的翻译（设计 07「环境变量」「处理函数的次序」，2026-12-02）：CGI 环境变量的拼法、CGI 头的解析。表驱动，不碰库。
 */

const ROOT = "C:\\srv\\projects";
const REPO = "C:\\srv\\projects\\30000000-0000-4000-8000-000000000001.git";
const RELATIVE = "30000000-0000-4000-8000-000000000001.git";
const ACCOUNT = "10000000-0000-4000-8000-000000000001";

function env(suffix: "info/refs" | "git-upload-pack" | "git-receive-pack", overrides = {}) {
  return cgiEnv({
    root: ROOT,
    repoPath: REPO,
    relativeRepo: RELATIVE,
    suffix,
    method: "GET",
    query: "service=git-upload-pack",
    headers: {},
    accountId: ACCOUNT,
    ...overrides,
  });
}

describe("CGI 环境变量（设计 07「环境变量」）", () => {
  it("仓库在哪：GIT_PROJECT_ROOT、PATH_TRANSLATED（后缀一律正斜杠）、PATH_INFO 相对根目录", () => {
    const vars = env("info/refs");
    expect(vars.GIT_PROJECT_ROOT).toBe(ROOT);
    expect(vars.PATH_TRANSLATED).toBe(`${REPO}/info/refs`);
    expect(vars.PATH_INFO).toBe(`/${RELATIVE}/info/refs`);
    // 服务地址的后缀也是正斜杠
    expect(env("git-receive-pack").PATH_TRANSLATED).toBe(`${REPO}/git-receive-pack`);
    expect(env("git-receive-pack").PATH_INFO).toBe(`/${RELATIVE}/git-receive-pack`);
  });

  it("方法、查询串原样；导出全开；REMOTE_USER 是令牌所属账号的编号", () => {
    const vars = env("git-upload-pack", { method: "POST", query: "" });
    expect(vars.REQUEST_METHOD).toBe("POST");
    expect(vars.QUERY_STRING).toBe("");
    expect(vars.GIT_HTTP_EXPORT_ALL).toBe("1");
    expect(vars.REMOTE_USER).toBe(ACCOUNT);
  });

  it("有的请求头才给对应的变量，没有的请求头不出现", () => {
    expect(env("git-upload-pack").CONTENT_TYPE).toBeUndefined();
    expect(env("git-upload-pack").CONTENT_LENGTH).toBeUndefined();
    expect(env("git-upload-pack").HTTP_CONTENT_ENCODING).toBeUndefined();
    expect(env("git-upload-pack").HTTP_GIT_PROTOCOL).toBeUndefined();
    const vars = env("git-receive-pack", {
      headers: {
        contentType: "application/x-git-receive-pack-request",
        contentEncoding: "gzip",
        gitProtocol: "version=2",
      },
    });
    expect(vars.CONTENT_TYPE).toBe("application/x-git-receive-pack-request");
    expect(vars.CONTENT_LENGTH).toBeUndefined();
    expect(vars.HTTP_CONTENT_ENCODING).toBe("gzip");
    expect(vars.HTTP_GIT_PROTOCOL).toBe("version=2");
  });

  it("POSIX 风格的路径原样过，不强加反斜杠", () => {
    const vars = cgiEnv({
      root: "/srv/projects",
      repoPath: "/srv/projects/30000000-0000-4000-8000-000000000001.git",
      relativeRepo: RELATIVE,
      suffix: "git-upload-pack",
      method: "POST",
      query: "",
      headers: {},
      accountId: ACCOUNT,
    });
    expect(vars.PATH_TRANSLATED).toBe(
      "/srv/projects/30000000-0000-4000-8000-000000000001.git/git-upload-pack",
    );
    expect(vars.PATH_INFO).toBe(`/${RELATIVE}/git-upload-pack`);
  });
});

describe("CGI 头的解析（设计 07「处理函数的次序」第 6 步）", () => {
  const encoder = new TextEncoder();
  const bytes = (text: string): Uint8Array => encoder.encode(text);

  it("Status 没有就是 200；Content-Type 等头原样收；头块之后的字节是余下的正文", () => {
    const parsed = parseCgiHead(
      bytes("Expires: Fri, 01 Jan 1980 00:00:00 GMT\r\nContent-Type: text/plain\r\n\r\nhello"),
    );
    expect(parsed?.status).toBe(200);
    expect(parsed?.headers.get("content-type")).toBe("text/plain");
    expect(parsed?.headers.get("expires")).toBe("Fri, 01 Jan 1980 00:00:00 GMT");
    expect(new TextDecoder().decode(parsed?.rest)).toBe("hello");
  });

  it("有 Status 就照它；出错时 http-backend 把头块写两遍，只认第一段", () => {
    const first = "Status: 500 Internal Server Error\r\nContent-Type: text/plain\r\n\r\n";
    const parsed = parseCgiHead(bytes(`${first}Status: 500 Internal Server Error\r\n\r\noops`));
    expect(parsed?.status).toBe(500);
    expect(new TextDecoder().decode(parsed?.rest)).toBe(
      "Status: 500 Internal Server Error\r\n\r\noops",
    );
  });

  it("只有换行没有空行的头块还不完整：回 undefined；头块超过上限也回 undefined 之外，由调用方拒绝", () => {
    expect(parseCgiHead(bytes("Content-Type: text/plain\r\n"))).toBeUndefined();
    expect(parseCgiHead(bytes("Content-Type: text/plain\r\nX: y"))).toBeUndefined();
  });

  it("只有 LF 的头块也认；头的名字不分大小写；状态码解析不出就按 200", () => {
    const parsed = parseCgiHead(bytes("content-type: a/b\nstatus: not-a-number\n\nbody"));
    expect(parsed?.status).toBe(200);
    expect(parsed?.headers.get("Content-Type")).toBe("a/b");
    expect(new TextDecoder().decode(parsed?.rest)).toBe("body");
  });
});
