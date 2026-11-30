import { ExecutorError, type ExecutorFailure } from "@nexus/servers";
import { describe, expect, it } from "vitest";
import { flipOf, healthOf, nextRounds, parseStatusLines, type StatusLine } from "./health.ts";

/**
 * 健康七态怎么判（规格 RL-29、RL-33；设计 06b「探测与待发布」）。纯函数，表驱动，不碰数据库。
 */

const err = (kind: ExecutorFailure): ExecutorError =>
  new ExecutorError({ kind, exitCode: null, stderr: "", command: [] });
const GOOD: StatusLine = {
  index: 0,
  active: "active",
  enabled: "enabled",
  code: "200",
  version: "",
};
const line = (patch: Partial<StatusLine>): StatusLine => ({ ...GOOD, ...patch });

describe("healthOf：按规格 RL-29 的次序判", () => {
  it.each([
    [
      "停用 → disabled（排在最前：连不上也是 disabled）",
      { enabled: false, deployed: true, error: err("unreachable"), line: undefined },
      "disabled",
    ],
    [
      "没发成过 → not_deployed（排在连不上之前）",
      { enabled: true, deployed: false, error: err("unreachable"), line: undefined },
      "not_deployed",
    ],
    [
      "执行器连不上 → unreachable",
      { enabled: true, deployed: true, error: err("unreachable"), line: undefined },
      "unreachable",
    ],
    [
      "认不过钥匙是连不上那一族",
      { enabled: true, deployed: true, error: err("auth_rejected"), line: undefined },
      "unreachable",
    ],
    [
      "解析不出主机是连不上那一族",
      { enabled: true, deployed: true, error: err("host_unknown"), line: undefined },
      "unreachable",
    ],
    [
      "主机密钥变了是连不上那一族",
      { enabled: true, deployed: true, error: err("host_key_mismatch"), line: undefined },
      "unreachable",
    ],
    [
      "超时是连不上那一族",
      { enabled: true, deployed: true, error: err("timed_out"), line: undefined },
      "unreachable",
    ],
    [
      "平台用不了连服务器的工具是连不上那一族",
      { enabled: true, deployed: true, error: err("unavailable"), line: undefined },
      "unreachable",
    ],
    [
      "命令没跑成（别的错）→ unknown",
      { enabled: true, deployed: true, error: err("remote_failed"), line: undefined },
      "unknown",
    ],
    [
      "这一行读不出 → unknown",
      { enabled: true, deployed: true, error: undefined, line: undefined },
      "unknown",
    ],
    [
      "查活性出错但健康路径回 200 → unknown，不是 healthy（规格点名的例子）",
      { enabled: true, deployed: true, error: undefined, line: line({ active: "" }) },
      "unknown",
    ],
    [
      "自启问不出来、活性正常、回 200 → unknown",
      { enabled: true, deployed: true, error: undefined, line: line({ enabled: "" }) },
      "unknown",
    ],
    [
      "状态码问不出来 → unknown",
      { enabled: true, deployed: true, error: undefined, line: line({ code: "" }) },
      "unknown",
    ],
    [
      "服务停了、没设自启 → stopped",
      {
        enabled: true,
        deployed: true,
        error: undefined,
        line: line({ active: "inactive", enabled: "disabled", code: "000" }),
      },
      "stopped",
    ],
    [
      "服务停了、单元被屏蔽 → stopped",
      {
        enabled: true,
        deployed: true,
        error: undefined,
        line: line({ active: "inactive", enabled: "masked", code: "000" }),
      },
      "stopped",
    ],
    [
      "服务停了但设了自启 → unhealthy",
      {
        enabled: true,
        deployed: true,
        error: undefined,
        line: line({ active: "inactive", code: "000" }),
      },
      "unhealthy",
    ],
    [
      "服务失败退出 → unhealthy",
      {
        enabled: true,
        deployed: true,
        error: undefined,
        line: line({ active: "failed", code: "000" }),
      },
      "unhealthy",
    ],
    [
      "服务在启动中 → 还不算在跑",
      {
        enabled: true,
        deployed: true,
        error: undefined,
        line: line({ active: "activating", code: "000" }),
      },
      "unhealthy",
    ],
    [
      "服务在跑、健康路径回 500 → unhealthy",
      { enabled: true, deployed: true, error: undefined, line: line({ code: "500" }) },
      "unhealthy",
    ],
    [
      "服务在跑、没人应答 → unhealthy",
      { enabled: true, deployed: true, error: undefined, line: line({ code: "000" }) },
      "unhealthy",
    ],
    ["都好 → healthy", { enabled: true, deployed: true, error: undefined, line: GOOD }, "healthy"],
    [
      "回 204 不算 200 → unhealthy",
      { enabled: true, deployed: true, error: undefined, line: line({ code: "204" }) },
      "unhealthy",
    ],
  ] as const)("%s", (_label, input, expected) => {
    expect(healthOf(input as never)).toBe(expected);
  });
});

describe("parseStatusLines：探测那条命令的输出，一行一条绑定", () => {
  it("序号、活性、自启、状态码、版本五格，制表符隔开；空的格就是空串", () => {
    expect(
      parseStatusLines("0\tactive\tenabled\t200\t1.2.3\n1\tinactive\tdisabled\t000\t\n"),
    ).toEqual([
      { index: 0, active: "active", enabled: "enabled", code: "200", version: "1.2.3" },
      { index: 1, active: "inactive", enabled: "disabled", code: "000", version: "" },
    ]);
    expect(parseStatusLines("")).toEqual([]);
  });

  it("读不出的一行回 undefined：格数不对、序号不是数", () => {
    expect(parseStatusLines("0\tactive\tenabled\t200\n")).toEqual([undefined]);
    expect(parseStatusLines("x\tactive\tenabled\t200\t\n")).toEqual([undefined]);
    expect(parseStatusLines("0\tactive\tenabled\t200\t\nbroken\n")).toEqual([
      { index: 0, active: "active", enabled: "enabled", code: "200", version: "" },
      undefined,
    ]);
  });
});

describe("翻转才发事件（规格 RL-33；裁决第 6 题）", () => {
  it("连续不是 healthy 的轮数：healthy、disabled、not_deployed 不数（清零），别的加一", () => {
    expect(nextRounds(3, "healthy")).toBe(0);
    expect(nextRounds(3, "disabled")).toBe(0);
    expect(nextRounds(3, "not_deployed")).toBe(0);
    for (const health of ["unhealthy", "unreachable", "stopped", "unknown"] as const) {
      expect(nextRounds(0, health), health).toBe(1);
      expect(nextRounds(4, health), health).toBe(5);
    }
  });

  it("第二轮才发 down（之后一直不健康不重发）；发过 down 的回到 healthy 第一轮就发 up；没发过 down 的不发 up", () => {
    expect(flipOf(0, "unhealthy")).toBeUndefined();
    expect(flipOf(1, "unhealthy")).toBe("down");
    expect(flipOf(2, "unhealthy")).toBeUndefined();
    expect(flipOf(9, "unreachable")).toBeUndefined();
    expect(flipOf(2, "healthy")).toBe("up");
    expect(flipOf(5, "healthy")).toBe("up");
    expect(flipOf(1, "healthy")).toBeUndefined();
    expect(flipOf(0, "healthy")).toBeUndefined();
    expect(flipOf(2, "disabled")).toBeUndefined();
    expect(flipOf(2, "not_deployed")).toBeUndefined();
  });
});
