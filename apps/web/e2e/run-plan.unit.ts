import { describe, expect, it } from "vitest";
import {
  NO_DEPS,
  PROJECT_OPTIONS,
  UI_OPTIONS,
  countListedProjects,
  planFrom,
  projectOfListLine,
  withoutOptions,
} from "./run-plan.ts";

// 端到端「跑哪几趟」的纯逻辑（审查 T-0104 复核的 R-01 到 R-03，2026-12-04）：Playwright 列出来的清单怎么数、数完怎么定、
// 哪些选项要摘。文件名用 .unit.ts 不用 .test.ts：e2e/ 这个目录 Playwright 也在扫，*.test.ts、*.spec.ts 会被它当成走查加载。

const MAIN = "chromium";
const PLATFORM = "chromium-platform";
const line = (project: string, file: string, title: string): string =>
  `  [${project}] › e2e\\${file}:68:3 › 设置页的安检一栏 › ${title}`;
/** 一份 `--list` 的输出：行用 Windows 的回车换行，结尾是 Total 那行（条数就是行数）。 */
const listing = (lines: readonly string[]): string =>
  [
    "Listing tests:",
    ...lines,
    `Total: ${String(lines.length)} tests in ${String(lines.length)} files`,
  ].join("\r\n");
const mainLine = line(MAIN, "login.spec.ts", "退出");
const platformLine = line(PLATFORM, "inspection.spec.ts", "自检");

describe("数清单：每个项目各几条", () => {
  it("两个项目的行各归各的，先后同列出来的先后；回车换行也认", () => {
    expect(countListedProjects(listing([mainLine, platformLine]))).toEqual({
      [MAIN]: 1,
      [PLATFORM]: 1,
    });
    expect(Object.keys(countListedProjects(listing([platformLine, mainLine])) ?? {})).toEqual([
      PLATFORM,
      MAIN,
    ]);
  });

  it("一条都没有列出来：空表，不是认不出（调用方据此红着退出）", () => {
    expect(countListedProjects(listing([]))).toEqual({});
  });

  it("结尾没有 Total 那行：认不出（null），不当成 0 条", () => {
    expect(countListedProjects(`Listing tests:\r\n${mainLine}\r\n`)).toBeNull();
    expect(countListedProjects("")).toBeNull();
  });

  it("Total 和行数对不上：认不出（null）——行的写法变了就红，不悄悄漏跑一侧", () => {
    expect(countListedProjects(`Listing tests:\n${mainLine}\nTotal: 2 tests in 1 file`)).toBeNull();
  });

  it("只有用例行算数", () => {
    expect(projectOfListLine(mainLine)).toBe(MAIN);
    expect(projectOfListLine("Listing tests:")).toBeUndefined();
    expect(projectOfListLine("Total: 9 tests in 1 file")).toBeUndefined();
    expect(projectOfListLine("")).toBeUndefined();
  });
});

describe("按条数定跑哪几趟", () => {
  it("两边都有条数：两趟，先后同列出来的先后（`.spec.ts` 这种宽过滤词两边都命中，R-02）", () => {
    expect(planFrom({ [MAIN]: 123, [PLATFORM]: 9 })).toEqual({
      kind: "runs",
      counted: { [MAIN]: 123, [PLATFORM]: 9 },
      passes: [
        { project: MAIN, options: [`--project=${MAIN}`, NO_DEPS] },
        { project: PLATFORM, options: [`--project=${PLATFORM}`, NO_DEPS] },
      ],
    });
  });

  it("只有一边有条数：只跑那一趟，另一边 0 条的不跑", () => {
    expect(planFrom({ [MAIN]: 0, [PLATFORM]: 1 })).toMatchObject({
      kind: "runs",
      passes: [{ project: PLATFORM, options: [`--project=${PLATFORM}`, NO_DEPS] }],
    });
    expect(planFrom({ [MAIN]: 8, [PLATFORM]: 0 })).toMatchObject({
      kind: "runs",
      passes: [{ project: MAIN }],
    });
  });

  it("一个都没有：none（标题打错，R-01）——run.ts 红着退出，不起任何服务", () => {
    expect(planFrom({})).toEqual({ kind: "none", counted: {} });
    expect(planFrom({ [MAIN]: 0, [PLATFORM]: 0 })).toEqual({
      kind: "none",
      counted: { [MAIN]: 0, [PLATFORM]: 0 },
    });
  });

  it("配置里以后多一个项目：列出来了就有一趟，不被悄悄丢下", () => {
    expect(planFrom({ [MAIN]: 3, other: 2 })).toMatchObject({
      kind: "runs",
      passes: [{ project: MAIN }, { project: "other" }],
    });
  });
});

describe("摘选项", () => {
  it("正式跑：人点的项目摘掉，两种写法都认，`--project x` 的 x 一起摘", () => {
    expect(withoutOptions(["--project=chromium-plat*", "-g", "自检"], PROJECT_OPTIONS)).toEqual([
      "-g",
      "自检",
    ]);
    // 过滤词写在项目前面才对（`login.spec.ts --project chromium-platform`）；反过来写，紧跟其后的词 Playwright 也当成项目名，见下一条。
    expect(withoutOptions(["login.spec.ts", "--project", PLATFORM], PROJECT_OPTIONS)).toEqual([
      "login.spec.ts",
    ]);
  });

  it("一个开关跟两个名字（Playwright 帮助里的写法 `--project chromium chromium-platform`，R-06）：名字一直摘到下一个选项", () => {
    expect(withoutOptions(["--project", MAIN, PLATFORM, "--list"], PROJECT_OPTIONS)).toEqual([
      "--list",
    ]);
    expect(withoutOptions(["--project", MAIN, PLATFORM], PROJECT_OPTIONS)).toEqual([]);
    expect(withoutOptions(["--project", MAIN, PLATFORM, "-g", "自检"], PROJECT_OPTIONS)).toEqual([
      "-g",
      "自检",
    ]);
    // 口径同 Playwright：紧跟在 `--project` 后面的词都算项目名。`--project chromium login.spec.ts` 在对账那一步就是红的
    // （2026-12-04 实测：`Project(s) "login.spec.ts" not found`），这里也一摘到底，不给它漏成过滤词。
    expect(withoutOptions(["--project", MAIN, "login.spec.ts"], PROJECT_OPTIONS)).toEqual([]);
  });

  it("只跟一个值的选项不多摘：`--ui-host h` 后面那个词是过滤词，留着", () => {
    expect(withoutOptions(["--ui-host", "h", "login.spec.ts"], UI_OPTIONS)).toEqual([
      "login.spec.ts",
    ]);
  });

  it("数条数那一步：界面模式的选项摘掉（带了 --ui-host、--ui-port 也算开界面），人点的项目留给 Playwright 认", () => {
    expect(
      withoutOptions(
        [
          "--ui",
          "--project=chromium-plat*",
          "--ui-host",
          "127.0.0.1",
          "--ui-port",
          "0",
          "-g",
          "自检",
        ],
        UI_OPTIONS,
      ),
    ).toEqual(["--project=chromium-plat*", "-g", "自检"]);
    expect(withoutOptions(["--ui-host=h", "--ui-port=0", "-g", "自检"], UI_OPTIONS)).toEqual([
      "-g",
      "自检",
    ]);
  });
});
