import { GitError, type GitRunner } from "@nexus/projects";
import { describe, expect, it } from "vitest";
import {
  DECLARATION_FILE,
  DEFAULT_HEALTH_PATH,
  readCommit,
  readDeclaration,
  validateDeclaration,
} from "./declaration.ts";

/**
 * 部署声明的校验和从裸仓读（规格 RL-26；设计 06b「部署声明」）。表驱动，不碰数据库、不起进程。
 * 控制字符在运行期拼（源码里不放不可见字符）。
 */

const FULL = {
  build: "npm ci && npm run build",
  start: "node dist/main.js",
  port: 8080,
  healthPath: "/api/health",
  migrations: {
    dir: "migrations",
    list: "node dist/migrate.js --pending",
    apply: "node dist/migrate.js up",
  },
};
const withMigrations = (dir: string): string =>
  JSON.stringify({ ...FULL, migrations: { ...FULL.migrations, dir } });
const NUL = String.fromCharCode(0);
const BELL = String.fromCharCode(7);
const LINE_SEPARATOR = String.fromCharCode(0x2028);

describe("validateDeclaration（表驱动）", () => {
  it.each([
    ["合法：五样全给", JSON.stringify(FULL)],
    ["合法：只给必给的两样，healthPath 缺省，没有构建和迁移", '{"start":"node main.js","port":80}'],
    ["合法：迁移目录带末尾斜杠，回规范形式（去掉斜杠）", withMigrations("db/migrate/")],
    [
      "合法：healthPath 是可见的 ASCII，带查询串的分隔符也行",
      JSON.stringify({ start: "x", port: 1, healthPath: "/health?full=1" }),
    ],
    [
      '合法：命令里有引号、分号、中文——它是数据，由远端的 sh -c "$2" 执行',
      JSON.stringify({ start: `sh -c "echo '你好'; exit 0"`, port: 80 }),
    ],
    ["合法：端口取两头", JSON.stringify({ start: "x", port: 1 })],
    ["合法：端口取另一头", JSON.stringify({ start: "x", port: 65535 })],
  ])("%s", (_label, text) => {
    expect(validateDeclaration(text).ok, _label).toBe(true);
  });

  it.each([
    ["不是合法的 JSON", "{"],
    ["是 JSON 但不是对象", "[1, 2]"],
    ["缺 start", '{"port":80}'],
    ["缺 port", '{"start":"x"}'],
    ["port 是 0", JSON.stringify({ start: "x", port: 0 })],
    ["port 是 65536", JSON.stringify({ start: "x", port: 65536 })],
    ["port 是小数", JSON.stringify({ start: "x", port: 80.5 })],
    ["port 是文字", JSON.stringify({ start: "x", port: "80" })],
    ["start 是空串", JSON.stringify({ start: "", port: 80 })],
    // 只写空白原先收得下（审查 06b 的观察，2026-12-01）：ExecStart 就是空的，发布败在重启那一步、看不出是声明写错。
    ["start 只写空格", JSON.stringify({ start: "   ", port: 80 })],
    ["start 只写制表符和换行符以外的空白（全角空格）", JSON.stringify({ start: "　", port: 80 })],
    ["build 只写空白", JSON.stringify({ start: "x", port: 80, build: "   " })],
    [
      "list 只写空白",
      JSON.stringify({
        start: "x",
        port: 80,
        migrations: { dir: "m", list: "  ", apply: "up" },
      }),
    ],
    [
      "apply 只写空白",
      JSON.stringify({ start: "x", port: 80, migrations: { dir: "m", list: "ls", apply: " " } }),
    ],
    ["start 带换行（不是单行）", JSON.stringify({ start: "a\nb", port: 80 })],
    ["start 带制表符（控制字符）", JSON.stringify({ start: "a\tb", port: 80 })],
    ["start 带 NUL", JSON.stringify({ start: `a${NUL}b`, port: 80 })],
    ["start 带行分隔符 U+2028", JSON.stringify({ start: `a${LINE_SEPARATOR}b`, port: 80 })],
    ["start 超过 2000 个字符", JSON.stringify({ start: "x".repeat(2001), port: 80 })],
    ["表外的键（env）", JSON.stringify({ ...FULL, env: { A: "1" } })],
    [
      "迁移三样只有两样（缺 apply）",
      JSON.stringify({ ...FULL, migrations: { dir: "m", list: "l" } }),
    ],
    [
      "迁移三样多一样（多了 up）",
      JSON.stringify({ ...FULL, migrations: { ...FULL.migrations, up: "u" } }),
    ],
    ["迁移目录以 / 开头", withMigrations("/migrations")],
    ["迁移目录带 .. 段", withMigrations("../migrations")],
    ["迁移目录带 . 段", withMigrations("./migrations")],
    ["迁移目录中间带 .. 段", withMigrations("db/../migrations")],
    ["迁移目录带空白", withMigrations("my migrations")],
    ["迁移目录是空串", withMigrations("")],
    ["迁移目录只有斜杠", withMigrations("/")],
    ["迁移目录超过 512 个字符", withMigrations(`${"a".repeat(512)}/b`)],
    ["healthPath 不以 / 开头", JSON.stringify({ start: "x", port: 80, healthPath: "api/health" })],
    ["healthPath 带空格", JSON.stringify({ start: "x", port: 80, healthPath: "/api health" })],
    ["healthPath 带 #", JSON.stringify({ start: "x", port: 80, healthPath: "/health#x" })],
    ["healthPath 带非 ASCII", JSON.stringify({ start: "x", port: 80, healthPath: "/健康" })],
    [
      "healthPath 超过 512 个字符",
      JSON.stringify({ start: "x", port: 80, healthPath: `/${"a".repeat(512)}` }),
    ],
    ["healthPath 是空串", JSON.stringify({ start: "x", port: 80, healthPath: "" })],
    ["build 是数字", JSON.stringify({ ...FULL, build: 1 })],
    ["build 是空串", JSON.stringify({ ...FULL, build: "" })],
    [
      "list 带控制字符",
      JSON.stringify({ ...FULL, migrations: { ...FULL.migrations, list: `a${BELL}b` } }),
    ],
    ["migrations 是数组", JSON.stringify({ ...FULL, migrations: ["a"] })],
  ])("%s → ok 假", (_label, text) => {
    expect(validateDeclaration(text).ok, _label).toBe(false);
  });

  it("缺省值：不给 healthPath 回 /api/health；给了就用给的", () => {
    const minimal = validateDeclaration('{"start":"x","port":80}');
    expect(minimal.ok && minimal.value.healthPath).toBe(DEFAULT_HEALTH_PATH);
    const given = validateDeclaration('{"start":"x","port":80,"healthPath":"/hz"}');
    expect(given.ok && given.value.healthPath).toBe("/hz");
  });

  it("长度按码点数：两千个汉字的命令通过，两千零一个不通过；没有的键不出现在值里", () => {
    expect(validateDeclaration(JSON.stringify({ start: "启".repeat(2000), port: 80 })).ok).toBe(
      true,
    );
    expect(validateDeclaration(JSON.stringify({ start: "启".repeat(2001), port: 80 })).ok).toBe(
      false,
    );
    const minimal = validateDeclaration('{"start":"x","port":80}');
    expect(minimal.ok && Object.keys(minimal.value).sort()).toEqual([
      "healthPath",
      "port",
      "start",
    ]);
  });

  // 2026-12-04 T-0097（数据地图规格 DM-10 裁决题 1：数据声明另立文件 nexus.data.json，部署声明的校验一个字不改）。
  it("部署声明不认数据声明：仓库里带不带 nexus.data.json、部署声明里多写一个 data 段，校验的结果和以前一样", () => {
    const plain = validateDeclaration(JSON.stringify(FULL));
    expect(plain.ok).toBe(true);
    // 数据声明并进部署声明的写法（裁决没选的那一条）不合形：部署声明是严格对象，没有 data 这一项。
    const withData = validateDeclaration(
      JSON.stringify({
        ...FULL,
        data: { paths: [{ path: "data/app.db", kind: "file", note: "" }] },
      }),
    );
    expect(withData.ok).toBe(false);
    // 从裸仓读部署声明只读它自己那个文件，命令里不会出现数据声明的文件名（各读各的）。
    expect(DECLARATION_FILE).toBe("nexus.deploy.json");
    expect(JSON.stringify(FULL)).not.toContain("nexus.data.json");
  });
});

/** 一个只会按脚本回话的 git 执行器：记下每条命令的参数，按次序回预先备好的结局。 */
function fakeGit(script: Array<{ stdout?: string; stderr?: string }>): GitRunner & {
  calls: string[][];
} {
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

const COMMIT = "a".repeat(40);

describe("readDeclaration：文件在不在由 git 的成败分开认", () => {
  it("提交里有合法的声明：ok 真；命令是 git --git-dir <裸仓> show <提交>:nexus.deploy.json，只读", async () => {
    const git = fakeGit([{ stdout: JSON.stringify(FULL) }]);
    const read = await readDeclaration(git, "/repos/p.git", COMMIT);
    expect(read.ok).toBe(true);
    expect(git.calls).toEqual([
      ["--git-dir", "/repos/p.git", "show", `${COMMIT}:${DECLARATION_FILE}`],
    ]);
  });

  it("git 说路径不存在 → declaration_missing", async () => {
    const git = fakeGit([
      { stderr: `fatal: path '${DECLARATION_FILE}' does not exist in '${COMMIT}'` },
    ]);
    expect(await readDeclaration(git, "/r", COMMIT)).toEqual({
      ok: false,
      reason: "declaration_missing",
    });
  });

  it("提交里有文件但不合形 → declaration_invalid", async () => {
    const git = fakeGit([{ stdout: '{"start":"x"}' }]);
    expect(await readDeclaration(git, "/r", COMMIT)).toEqual({
      ok: false,
      reason: "declaration_invalid",
    });
  });

  it("别的 git 失败（提交号不对）、执行器抛了别的错 → declaration_invalid，原因交给 onError 写日志", async () => {
    const seen: unknown[] = [];
    const git = fakeGit([{ stderr: "fatal: invalid object name abc" }]);
    expect(await readDeclaration(git, "/r", COMMIT, (err) => seen.push(err))).toEqual({
      ok: false,
      reason: "declaration_invalid",
    });
    const broken: GitRunner = { run: () => Promise.reject(new Error("接线错了")) };
    expect(await readDeclaration(broken, "/r", COMMIT, (err) => seen.push(err))).toEqual({
      ok: false,
      reason: "declaration_invalid",
    });
    expect(seen.length).toBe(2);
  });
});

describe("readCommit：git log -1 读一个提交的三样", () => {
  it("编号、提交时间（转成 UTC 的 ISO）、标题（多行并回一行）", async () => {
    const git = fakeGit([
      { stdout: `${COMMIT}\n2026-11-30T08:00:00+08:00\n标题的第一行\n标题的第二行\n` },
    ]);
    expect(await readCommit(git, "/r.git", "main")).toEqual({
      commit: COMMIT,
      committedAt: "2026-11-30T00:00:00.000Z",
      subject: "标题的第一行\n标题的第二行",
    });
    expect(git.calls).toEqual([
      ["--git-dir", "/r.git", "log", "-1", "--format=%H%n%cI%n%s", "main"],
    ]);
  });

  it.each([
    ["输出是空的", ""],
    ["第一行不是四十位十六进制", "abc\n2026-11-30T00:00:00Z\nx\n"],
    ["时间读不出", `${COMMIT}\nnot a date\nx\n`],
  ])("%s → 抛", async (_label, stdout) => {
    await expect(readCommit(fakeGit([{ stdout }]), "/r.git", "main")).rejects.toThrow(
      "提交读不出来",
    );
  });
});
