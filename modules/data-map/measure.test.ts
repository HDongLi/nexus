import { ExecutorError } from "@nexus/servers";
import { describe, expect, it } from "vitest";
import { parseMeasureLine, parseMeasureOutput, setupProblem, toDataStates } from "./measure.ts";
import { AUDIT_SENTENCES, MEASURE_PROBLEMS, PATH_REASONS, problemOf } from "./sentences.ts";
import type { DataPath } from "./schemas.ts";

/**
 * 十三格的行怎么读、怎么拼成 DataState（规格 DM-32 到 DM-35；设计 13「一台服务器的步骤」④）。
 * 纯函数、表驱动，不碰数据库、不起进程。
 */

const T = "\t";
/** 一行十三格：前六格加三个侧车各两格、原因一格。 */
const row = (fields: string[]): string => fields.join(T);
const PRESENT = row([
  "0",
  "0",
  "present",
  "file",
  "4096",
  "1700000000",
  "12",
  "1700000001",
  "",
  "",
  "",
  "",
  "",
]);
const PRESENT_DIR = row(["0", "1", "present", "dir", "", "1700000002", "", "", "", "", "", "", ""]);
const MISSING = row(["0", "2", "missing", "", "", "", "", "", "", "", "", "", ""]);

describe("parseMeasureLine", () => {
  it("present 的文件：大小、纪元秒转 ISO、侧车在的那两格读出来、不在的是 null", () => {
    expect(parseMeasureLine(PRESENT)).toEqual({
      group: 0,
      index: 0,
      state: "present",
      isDir: false,
      size: 4096,
      mtime: 1700000000,
      wal: { size: 12, modifiedAt: new Date(1700000001 * 1000).toISOString() },
      shm: null,
      journal: null,
      reason: "",
    });
  });

  it("present 的目录：isDir 真、大小空；missing 三格以外的都空", () => {
    const dir = parseMeasureLine(PRESENT_DIR);
    expect(dir).toMatchObject({ state: "present", isDir: true, size: null, mtime: 1700000002 });
    expect(parseMeasureLine(MISSING)).toEqual({
      group: 0,
      index: 2,
      state: "missing",
      isDir: false,
      size: null,
      mtime: null,
      wal: null,
      shm: null,
      journal: null,
      reason: "",
    });
  });

  it("unreadable 的原因只认 permission 和 other；别的原因字按 other", () => {
    expect(
      parseMeasureLine(
        row(["1", "0", "unreadable", "", "", "", "", "", "", "", "", "", "permission"]),
      ),
    ).toMatchObject({
      state: "unreadable",
      reason: "permission",
    });
    expect(
      parseMeasureLine(row(["1", "0", "unreadable", "", "", "", "", "", "", "", "", "", "weird"])),
    ).toMatchObject({
      reason: "other",
    });
  });

  it("格数不对、状态不认识、时刻读不出：只认得组号和条号（broken）；组号条号读不出：undefined；空行 undefined", () => {
    expect(parseMeasureLine("2\t3\tpresent\tfile")).toEqual({ group: 2, index: 3, broken: true });
    expect(
      parseMeasureLine(row(["2", "3", "gone", "", "", "", "", "", "", "", "", "", ""])),
    ).toEqual({ group: 2, index: 3, broken: true });
    expect(
      parseMeasureLine(row(["2", "3", "present", "file", "1", "x", "", "", "", "", "", "", ""])),
    ).toEqual({ group: 2, index: 3, broken: true });
    expect(parseMeasureLine("nexus-data-map: boom")).toBeUndefined();
    expect(parseMeasureLine("")).toBeUndefined();
  });
});

describe("parseMeasureOutput", () => {
  it("按「组号:条号」归档；broken 的那行按 unreadable（other）；组号读不出的丢弃并交给 onDropped；末尾的 \\r 去掉", () => {
    const dropped: string[] = [];
    const lines = parseMeasureOutput(
      `${PRESENT}\n${MISSING}\r\n2\t3\tpresent\tfile\nboom\n\n`,
      (line) => dropped.push(line),
    );
    expect([...lines.keys()]).toEqual(["0:0", "0:2", "2:3"]);
    expect(lines.get("2:3")).toMatchObject({ state: "unreadable", reason: "other" });
    expect(lines.get("0:2")).toMatchObject({ state: "missing" });
    expect(dropped).toEqual(["boom"]);
  });
});

const DECLARED: DataPath[] = [
  { path: "data/app.db", kind: "file", note: "" },
  { path: "files", kind: "dir", note: "" },
  { path: "gone.txt", kind: "file", note: "" },
];

describe("toDataStates（规格 DM-32 的三个 DataState 逐字段）", () => {
  it("库文件带侧车、目录、不在的：八个键各对各的；sidecars 只看路径的名字", () => {
    const lines = parseMeasureOutput(`${PRESENT}\n${PRESENT_DIR}\n${MISSING}\n`, () => undefined);
    expect(toDataStates(DECLARED, lines, 0)).toEqual([
      {
        path: "data/app.db",
        kind: "file",
        state: "present",
        isDir: false,
        size: 4096,
        modifiedAt: new Date(1700000000 * 1000).toISOString(),
        sidecars: {
          wal: { size: 12, modifiedAt: new Date(1700000001 * 1000).toISOString() },
          shm: null,
          journal: null,
        },
        reason: "",
      },
      {
        path: "files",
        kind: "dir",
        state: "present",
        isDir: true,
        size: null,
        modifiedAt: new Date(1700000002 * 1000).toISOString(),
        sidecars: null,
        reason: "",
      },
      {
        path: "gone.txt",
        kind: "file",
        state: "missing",
        isDir: false,
        size: null,
        modifiedAt: "",
        sidecars: null,
        reason: "",
      },
    ]);
  });

  it("声明是文件实际是目录：isDir 真、state 是 present；权限不够：unreadable 且 reason 含「权限」（规格 DM-32、DM-34）", () => {
    const lines = parseMeasureOutput(
      `${row(["0", "0", "present", "dir", "", "1700000002", "", "", "", "", "", "", ""])}\n${row(["0", "1", "unreadable", "", "", "", "", "", "", "", "", "", "permission"])}\n`,
      () => undefined,
    );
    const states = toDataStates([DECLARED[0] as DataPath, DECLARED[1] as DataPath], lines, 0);
    expect(states[0]).toMatchObject({ state: "present", isDir: true, size: null });
    expect(states[1]).toMatchObject({ state: "unreadable", reason: PATH_REASONS.permission });
    expect(PATH_REASONS.permission).toContain("权限");
  });

  it("行坏了：按 unreadable（量不到，不是不存在）；没回这一条：平台自己的那句；组号都读不出的行整行丢弃；.db 的侧车三格都是 null", () => {
    // 第一条那一行格数不对：只认得组号和条号 → unreadable（other）；后两条根本没有行 → 「没有回这一条」。
    const lines = parseMeasureOutput("0\t0\tpresent\tfile", () => undefined);
    expect(lines.size, "组号条号读得出：不丢").toBe(1);
    expect(toDataStates(DECLARED, lines, 0).map((state) => [state.state, state.reason])).toEqual([
      ["unreadable", PATH_REASONS.other],
      ["unreadable", PATH_REASONS.unanswered],
      ["unreadable", PATH_REASONS.unanswered],
    ]);
    expect(toDataStates(DECLARED, lines, 0)[0]?.sidecars).toEqual({
      wal: null,
      shm: null,
      journal: null,
    });
    expect(toDataStates(DECLARED, lines, 0)[2]?.sidecars).toBeNull();
    expect(parseMeasureOutput("garbage", () => undefined).size).toBe(0);
  });
});

describe("配不上钥匙、档案、根目录的那几句；执行器拒绝的那几句", () => {
  it("没钥匙、没档案、没根目录、根目录不合成式各一句；都配上了回 appRoot", () => {
    expect(
      setupProblem(false, { host: "h" }, "/srv/apps", "0123abcd-1111-2222-3333-444444444444"),
    ).toEqual({ problem: MEASURE_PROBLEMS.noKey });
    expect(MEASURE_PROBLEMS.noKey).toContain("钥匙");
    expect(
      setupProblem(true, undefined, "/srv/apps", "0123abcd-1111-2222-3333-444444444444"),
    ).toEqual({ problem: MEASURE_PROBLEMS.noConnection });
    expect(setupProblem(true, { host: "h" }, "", "0123abcd-1111-2222-3333-444444444444")).toEqual({
      problem: MEASURE_PROBLEMS.noAppRoot,
    });
    expect(
      setupProblem(true, { host: "h" }, undefined, "0123abcd-1111-2222-3333-444444444444"),
    ).toEqual({ problem: MEASURE_PROBLEMS.noAppRoot });
    expect(
      setupProblem(true, { host: "h" }, "srv", "0123abcd-1111-2222-3333-444444444444"),
    ).toEqual({ problem: MEASURE_PROBLEMS.badAppRoot });
    expect(
      setupProblem(true, { host: "h" }, "/srv/apps", "0123abcd-1111-2222-3333-444444444444"),
    ).toEqual({ appRoot: "/srv/apps" });
  });

  it("problemOf：连不上那一族用执行器现成的句子（10 秒内没有回应），远端脚本非零退出是「命令没有跑成」", () => {
    const err = (
      kind: "unreachable" | "timed_out" | "remote_failed",
      exitCode: number | null,
    ): InstanceType<typeof ExecutorError> =>
      new ExecutorError({ kind, stderr: "", exitCode, command: [] });
    expect(problemOf(err("unreachable", 255), 10_000)).toBe("连不上这台服务器");
    expect(problemOf(err("timed_out", null), 10_000)).toBe("10 秒内没有回应");
    expect(problemOf(err("remote_failed", 1), 10_000)).toBe(MEASURE_PROBLEMS.commandFailed);
    // 审计那支命令没跑成是另一句（2026-12-04 T-0097：规格 DM-44 的话要说清是哪一支）；超时的句子跟着审计自己的时限。
    expect(problemOf(err("remote_failed", 1), 30_000, AUDIT_SENTENCES.commandFailed)).toBe(
      "完整性检查的命令在这台服务器上没有跑成",
    );
    expect(problemOf(err("timed_out", null), 30_000, AUDIT_SENTENCES.commandFailed)).toBe(
      "30 秒内没有回应",
    );
  });
});
