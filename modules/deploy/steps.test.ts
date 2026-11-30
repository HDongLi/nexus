import { ExecutorError } from "@nexus/servers";
import { describe, expect, it } from "vitest";
import { STEPS } from "./events.ts";
import {
  HEAVY_REASON,
  LINGER_REASON,
  STEP_LABEL,
  StepFailure,
  beforeSwitchReason,
  failureSentence,
  isBusFailure,
  isStepOrder,
  isUnreachableFamily,
  migrationNote,
  notSwitchedBackReason,
  parseHealthOutput,
  parseMigrationList,
  switchedBackReason,
  switchUnconfirmedReason,
  unreadableCurrentSentence,
} from "./sentences.ts";
import { DEFAULT_TUNING, type DeployTuning } from "./shared.ts";
import { LIMITS } from "./schemas.ts";

/**
 * 七步的骨架里纯函数的那一半（规格 RL-39、RL-42、RL-44、RL-45、RL-50；设计 06b「发起与七步」）。不碰数据库。
 */

describe("步骤表：表外的次序一律拒绝（规格 RL-39）", () => {
  it("恰好是那七步、那个次序", () => {
    expect(isStepOrder(STEPS)).toBe(true);
    expect(
      isStepOrder(["fetch", "build", "migrate", "switch", "restart", "health", "cleanup"]),
    ).toBe(true);
  });

  it.each([
    ["换了两步", ["fetch", "migrate", "build", "switch", "restart", "health", "cleanup"]],
    ["少一步", ["fetch", "build", "switch", "restart", "health", "cleanup"]],
    ["多一步", [...STEPS, "notify"]],
    [
      "多了一步表外的名字",
      ["fetch", "build", "migrate", "switch", "restart", "health", "notify", "cleanup"],
    ],
    [
      "收尾挪到健康检查之前",
      ["fetch", "build", "migrate", "switch", "restart", "cleanup", "health"],
    ],
    ["空的", []],
  ])("%s → 假", (_label, order) => {
    expect(isStepOrder(order)).toBe(false);
  });

  it("每步一句中文名，日志行和失败的原因都用它", () => {
    expect(STEP_LABEL).toEqual({
      fetch: "取码",
      build: "构建",
      migrate: "迁移",
      switch: "切换",
      restart: "重启",
      health: "健康检查",
      cleanup: "收尾",
    });
  });
});

describe("执行器的结局怎么归族", () => {
  it("连不上那一族：unreachable、认不过钥匙、解析不出、主机密钥变了、超时、平台用不了工具", () => {
    for (const kind of [
      "unreachable",
      "auth_rejected",
      "host_unknown",
      "host_key_mismatch",
      "timed_out",
      "unavailable",
    ] as const) {
      expect(isUnreachableFamily(kind), kind).toBe(true);
    }
    expect(isUnreachableFamily("remote_failed")).toBe(false);
    expect(isUnreachableFamily("aborted")).toBe(false);
  });

  it("一步失败了，原因里是哪一句：这一步自己翻的句子照用；超时说这一步的上限；连不上一句；其余兜底", () => {
    const tuning: Pick<DeployTuning, "totalMs" | "stepTimeoutMs"> = DEFAULT_TUNING;
    const refused = (
      kind: "timed_out" | "unreachable" | "remote_failed" | "aborted",
    ): ExecutorError => new ExecutorError({ kind, exitCode: null, stderr: "", command: [] });
    expect(failureSentence("build", new StepFailure("构建没有跑成"), tuning)).toBe("构建没有跑成");
    expect(failureSentence("fetch", refused("timed_out"), tuning)).toBe("取码超过了 120 秒的时限");
    expect(failureSentence("build", refused("timed_out"), tuning)).toBe("构建超过了时限");
    expect(failureSentence("migrate", refused("timed_out"), tuning)).toBe("迁移超过了时限");
    expect(failureSentence("health", refused("timed_out"), tuning)).toBe(
      "健康检查 60 秒内没有回 200",
    );
    expect(failureSentence("restart", refused("unreachable"), tuning)).toBe("连不上这台服务器");
    expect(failureSentence("switch", refused("remote_failed"), tuning)).toBe("切换没有跑成");
    expect(failureSentence("switch", new Error("别的"), tuning)).toBe("切换没有跑成");
    expect(failureSentence("health", refused("aborted"), tuning)).toBe("超过了 20 分钟的总时限");
    // 时限是构造参数：拨小了，句子里的数跟着变。
    expect(
      failureSentence("fetch", refused("timed_out"), {
        totalMs: 120_000,
        stepTimeoutMs: { ...DEFAULT_TUNING.stepTimeoutMs, fetch: 5_000 },
      }),
    ).toBe("取码超过了 5 秒的时限");
  });

  it("systemctl 连不上用户级的总线：按 linger 说（裁决第 2 题）", () => {
    expect(isBusFailure("Failed to connect to bus: No medium found")).toBe(true);
    expect(isBusFailure("System has not been booted with systemd as init system")).toBe(true);
    expect(isBusFailure("bash: systemctl: command not found")).toBe(false);
    expect(LINGER_REASON).toContain("linger");
  });
});

describe("原因那几句人话（规格 RL-45、RL-49）", () => {
  const COMMIT = "abcdef0123456789abcdef0123456789abcdef01";

  it("切换之前和切换本身：线上没动", () => {
    expect(beforeSwitchReason("build", "构建没有跑成")).toBe("构建没有成，线上没动：构建没有跑成");
    // 切换那一步没有别的可说（改名要么成要么不成）：只有前半句，不带冒号。
    expect(beforeSwitchReason("switch", "")).toBe("切换没有成，线上没动");
  });

  it("切换之后：切回了就说切回了（带上一版提交的前七位）；没切回是最重的话，带「需要人上机」", () => {
    expect(switchedBackReason("health", COMMIT)).toBe(
      "健康检查没有成，已切回上一版（abcdef0），线上是上一版",
    );
    const heavy = notSwitchedBackReason("restart");
    expect(heavy.startsWith("重启没有成，而且没能切回上一版")).toBe(true);
    expect(heavy).toContain(HEAVY_REASON);
    expect(heavy).toContain("需要人上机");
    expect(notSwitchedBackReason("health")).toContain("健康检查没有成");
  });

  it("切换命令没有带回结果、也问不出「当前」：原因照实说「没有确认」，收尾是最重的话（审查 D-02，2026-12-01）", () => {
    expect(switchUnconfirmedReason("切换超过了时限")).toBe(
      "切换的结果没有确认（切换超过了时限）：线上可能不可用，需要人上机",
    );
    expect(switchUnconfirmedReason("连不上这台服务器")).toBe(
      "切换的结果没有确认（连不上这台服务器）：线上可能不可用，需要人上机",
    );
    // 回非零那一句是空的（改名要么成要么不成）：不带括号，但「没有确认」和最重的话都在。
    expect(switchUnconfirmedReason("")).toBe("切换的结果没有确认：线上可能不可用，需要人上机");
    // 括号里说的是为什么没确认：连不上那一族（含 10 秒没回应）照旧一句，别的错说「回读没有成」——
    // 不借用 failureSentence 的「切换超过了时限」，那是切换这一步的时限，不是这一条只读命令的。
    const refused = (kind: "unreachable" | "timed_out"): ExecutorError =>
      new ExecutorError({ kind, exitCode: null, stderr: "", command: [] });
    expect(unreadableCurrentSentence(refused("unreachable"))).toBe("连不上这台服务器");
    expect(unreadableCurrentSentence(refused("timed_out"))).toBe("连不上这台服务器");
    expect(unreadableCurrentSentence(new Error("别的"))).toBe("回读「当前」没有成");
    expect(switchUnconfirmedReason(unreadableCurrentSentence(refused("unreachable")))).toBe(
      "切换的结果没有确认（连不上这台服务器）：线上可能不可用，需要人上机",
    );
  });
});

describe("两支命令的输出怎么读", () => {
  it("迁移的 list：一行一个名字，去首尾空白、空的跳过；至多 500 行、每行 1 到 200 个字符，超了算列不出", () => {
    expect(parseMigrationList(" 001_a.sql \n\n002_b.sql\n")).toEqual(["001_a.sql", "002_b.sql"]);
    expect(parseMigrationList("")).toEqual([]);
    expect(parseMigrationList("\n \n")).toEqual([]);
    expect(parseMigrationList("x".repeat(LIMITS.migrationNameMax))).toEqual(["x".repeat(200)]);
    expect(parseMigrationList("x".repeat(LIMITS.migrationNameMax + 1))).toBeUndefined();
    const many = Array.from(
      { length: LIMITS.migrationListMax },
      (_value, i) => `m${String(i)}.sql`,
    ).join("\n");
    expect(parseMigrationList(many)).toHaveLength(500);
    expect(parseMigrationList(`${many}\nmore.sql`)).toBeUndefined();
    // 名字里带控制字符（名字要原样写进步骤日志，一行名字里不能再藏换行或制表符）：算列不出。
    expect(parseMigrationList("a\tb.sql")).toBeUndefined();
    expect(parseMigrationList("a\u0007b.sql")).toBeUndefined();
  });

  it("「执行了哪几个迁移」那一句：至多列 20 个名字，多了说总数加「等」", () => {
    expect(migrationNote(["001_a.sql", "002_b.sql"])).toBe("执行了 2 个迁移：001_a.sql、002_b.sql");
    const many = Array.from({ length: 25 }, (_value, i) => `m${String(i)}.sql`);
    expect(migrationNote(many)).toBe(`执行了 25 个迁移：${many.slice(0, 20).join("、")} 等`);
  });

  it("健康检查：第几秒通过和自报的版本，制表符隔开；读不出版本就是空串", () => {
    expect(parseHealthOutput("20\t1.2.3\n")).toEqual({ seconds: 20, version: "1.2.3" });
    expect(parseHealthOutput("0\t\n")).toEqual({ seconds: 0, version: "" });
    expect(parseHealthOutput("abc\t1")).toBeUndefined();
    expect(parseHealthOutput("")).toBeUndefined();
    expect(parseHealthOutput("20\t".concat("a".repeat(200), "\n"))?.version).toHaveLength(200);
  });
});
