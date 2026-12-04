import { GitError, type GitRunner } from "@nexus/projects";
import { describe, expect, it } from "vitest";
import {
  DATA_DECLARATION_FILE,
  DEFAULT_PATHS_MAX,
  readDataDeclaration,
  readTopLevelNames,
  validateDataDeclaration,
} from "./declaration.ts";
import { LIMITS } from "./schemas.ts";

/**
 * 数据声明的校验和从裸仓读（规格 DM-10 到 DM-14；设计 13「数据声明」）。表驱动，不碰数据库、不起进程。
 * 控制字符在运行期拼（源码里不放不可见字符）。
 */

const path = (value: unknown, kind: unknown = "file", note = ""): string =>
  JSON.stringify({ paths: [{ path: value, kind, note }] });

describe("validateDataDeclaration（规格 DM-11 的表）", () => {
  it.each([
    ["库文件", path("data/app.db")],
    ["目录", path("files/pdfs", "dir")],
    ["多级目录", path("a/b/c/d.sqlite3", "dir", "上传的 PDF；来源是网页上传")],
    ["中文名、非 ASCII", path("数据/主库.db")],
    ["恰好 512 个字符", path(`${"a/".repeat(255)}bc`)],
    ["note 是 200 个码点（一个四字节字符算一个）", path("x.db", "file", "😀".repeat(200))],
  ])("%s → 通过", (_label, text) => {
    expect(validateDataDeclaration(text).ok, _label).toBe(true);
  });

  it.each([
    ["以斜杠开头", path("/data/x")],
    ["带 .. 段", path("a/../b")],
    ["带 . 段", path("a/./b")],
    ["有空段", path("a//b")],
    ["带空格", path("a b/c.db")],
    ["带换行", path(`a\nb`)],
    ["带制表符", path("a\tb")],
    ["带 NUL", path(`a${String.fromCharCode(0)}b`)],
    ["513 个字符", path(`${"a/".repeat(256)}b`)],
    ["kind 是 directory", path("files/pdfs", "directory")],
    ["path 是数字", JSON.stringify({ paths: [{ path: 1, kind: "file", note: "" }] })],
  ])("%s → 不通过", (_label, text) => {
    expect(validateDataDeclaration(text).ok, _label).toBe(false);
  });

  it("严格对象：多一个键、少 paths、paths 不是数组、一条多一个键，都不合形；一条都没有合法", () => {
    expect(validateDataDeclaration('{"paths":[],"root":"data"}').ok).toBe(false);
    expect(validateDataDeclaration("{}").ok).toBe(false);
    expect(validateDataDeclaration('{"paths":"data"}').ok).toBe(false);
    expect(
      validateDataDeclaration(
        '{"paths":[{"path":"a.db","kind":"file","note":"","serverRoot":"/x"}]}',
      ).ok,
    ).toBe(false);
    const empty = validateDataDeclaration('{"paths":[]}');
    expect(empty).toEqual({ ok: true, value: [] });
  });

  it("不是合法的 JSON、是 JSON 但不是对象：不合形", () => {
    expect(validateDataDeclaration("{").ok).toBe(false);
    expect(validateDataDeclaration("[1]").ok).toBe(false);
    expect(validateDataDeclaration("").ok).toBe(false);
  });

  it("条数上限：缺省 200；201 条不合形，调参后放得下", () => {
    const many = (count: number): string =>
      JSON.stringify({
        paths: Array.from({ length: count }, (_, i) => ({
          path: `f${i}.db`,
          kind: "file",
          note: "",
        })),
      });
    expect(DEFAULT_PATHS_MAX).toBe(200);
    expect(validateDataDeclaration(many(200)).ok).toBe(true);
    expect(validateDataDeclaration(many(201)).ok).toBe(false);
    expect(validateDataDeclaration(many(201), { pathsMax: 201 }).ok).toBe(true);
    expect(LIMITS).toEqual({ pathMax: 512, noteMax: 200, topNamesMax: 2000 });
  });

  it("文件名是 nexus.data.json，和部署声明并列", () => {
    expect(DATA_DECLARATION_FILE).toBe("nexus.data.json");
  });
});

/** 一个按脚本回话的 git 执行器：记下每条命令的参数，按次序回预先备好的结局。 */
function fakeGit(
  script: Array<{ stdout?: string; stderr?: string }>,
): GitRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(args) {
      calls.push([...args]);
      const next = script.shift();
      if (next === undefined) throw new Error("git 被多调了一次");
      if (next.stderr !== undefined) {
        throw new GitError({
          args,
          exitCode: 128,
          stderr: next.stderr,
          timedOut: false,
          timeoutMs: 1,
          cause: undefined,
        });
      }
      return { stdout: next.stdout ?? "", stderr: "" };
    },
  };
}

const COMMIT = "b".repeat(40);

describe("readDataDeclaration：五种结局分开认（规格 DM-13）", () => {
  it("发成的提交里有合法的声明 → deployed，带 paths；命令是 git --git-dir <裸仓> show <提交>:nexus.data.json，只读", async () => {
    const git = fakeGit([{ stdout: path("data/app.db") }]);
    expect(await readDataDeclaration(git, "/repos/p.git", COMMIT)).toEqual({
      source: "deployed",
      paths: [{ path: "data/app.db", kind: "file", note: "" }],
    });
    expect(git.calls).toEqual([["--git-dir", "/repos/p.git", "show", `${COMMIT}:nexus.data.json`]]);
  });

  it("git 说路径不存在 → missing", async () => {
    const git = fakeGit([
      { stderr: `fatal: path 'nexus.data.json' does not exist in '${COMMIT}'` },
    ]);
    expect(await readDataDeclaration(git, "/r", COMMIT)).toEqual({ source: "missing" });
  });

  it("有文件但不合形 → invalid", async () => {
    expect(
      await readDataDeclaration(
        fakeGit([{ stdout: '{"paths":[{"path":"/x","kind":"file","note":""}]}' }]),
        "/r",
        COMMIT,
      ),
    ).toEqual({
      source: "invalid",
    });
  });

  it("别的 git 失败（提交号不对）、超时、执行器抛了别的错 → unreadable，原因交给 onError 写日志", async () => {
    const seen: unknown[] = [];
    expect(
      await readDataDeclaration(fakeGit([{ stderr: "fatal: bad object" }]), "/r", COMMIT, (err) =>
        seen.push(err),
      ),
    ).toEqual({
      source: "unreadable",
    });
    const broken: GitRunner = { run: () => Promise.reject(new Error("接线错了")) };
    expect(await readDataDeclaration(broken, "/r", COMMIT, (err) => seen.push(err))).toEqual({
      source: "unreadable",
    });
    expect(seen.length).toBe(2);
  });
});

describe("readTopLevelNames：发成那个提交顶层的名字", () => {
  it("git ls-tree -z --name-only：文件和目录各一行，不带引号；空段丢掉", async () => {
    const git = fakeGit([{ stdout: `README.md\0nexus.deploy.json\0src\0数据\0` }]);
    expect(await readTopLevelNames(git, "/r.git", COMMIT)).toEqual([
      "README.md",
      "nexus.deploy.json",
      "src",
      "数据",
    ]);
    expect(git.calls).toEqual([["--git-dir", "/r.git", "ls-tree", "-z", "--name-only", COMMIT]]);
  });

  it("名字里带控制字符、条数超上限 → 抛（调用方记成「文件清单读不出来」）", async () => {
    await expect(
      readTopLevelNames(fakeGit([{ stdout: "a\nb\0" }]), "/r.git", COMMIT),
    ).rejects.toThrow("读不出来");
    const many = Array.from({ length: LIMITS.topNamesMax + 1 }, (_, i) => `f${i}`).join("\0");
    await expect(
      readTopLevelNames(fakeGit([{ stdout: `${many}\0` }]), "/r.git", COMMIT),
    ).rejects.toThrow("读不出来");
  });
});
