// Which Playwright projects a command line runs, decided before anything is started (2026-12-04, T-0096's follow-up
// to review T-0104: R-01, R-02, R-03).
//
// The inspection spec lives in its own project and waits for the main one (dependencies in playwright.config.ts).
// In one Playwright command the depended-on project is immune to the command line's filters: it runs whole. So run.ts
// runs the projects one pass each. The first version decided the passes by reading the words on the command line and
// got that wrong three ways (2026-12-04, review T-0104 re-check, all measured):
// - a mistyped `-g` matched nothing in either pass and both went green: a minute lost, not a word printed (R-01);
// - a wide file filter such as `.spec.ts` was read as "does not touch the inspection spec", which was skipped in
//   silence (R-02);
// - `--project=chromium-plat*` was not recognised as naming the inspection project, so the main suite ran first (R-03).
// Matching is Playwright's job, not this file's. run.ts asks it with one `--list` (list mode starts no servers) and
// hands the listing to countListedProjects; whatever Playwright listed gets a pass, whatever it did not list gets none,
// and nothing listed at all is a red exit. This file is pure, so those three have tests (run-plan.unit.ts).

/** 每趟只点名一个项目、带上 --no-deps：命令行上的过滤词对这一趟全部起作用，被依赖的项目不会整套加回来。 */
export const NO_DEPS = "--no-deps";

/** 一趟：加在 Playwright 命令行最前面的选项，和它点名的项目（只用来打印）。 */
export interface Pass {
  project: string;
  options: string[];
}

/**
 * 接下来跑哪几趟。
 * - `runs`：有条数的项目各一趟，先后同列出来的先后（配置里项目排在前的先跑）；
 * - `none`：一个项目都没有命中——run.ts 红着退出，不起任何服务（R-01 以前是两趟各「0 tests」、退出码 0）。
 * 两种都带着各项目的条数，run.ts 打印那一行用。
 */
export type Plan =
  | { kind: "runs"; counted: Readonly<Record<string, number>>; passes: Pass[] }
  | { kind: "none"; counted: Readonly<Record<string, number>> };

/**
 * 从各项目的条数定计划。认不认识项目名在这里不重要：列出来的都算（配置里以后加了第三个项目也不会被悄悄丢下），
 * 条数为 0 的不跑，一个都没有就是 none。
 */
export function planFrom(counted: Readonly<Record<string, number>>): Plan {
  const passes: Pass[] = [];
  for (const [project, count] of Object.entries(counted)) {
    if (count > 0) passes.push({ project, options: [`--project=${project}`, NO_DEPS] });
  }
  return passes.length === 0 ? { kind: "none", counted } : { kind: "runs", counted, passes };
}

/** `--list` 的一行用例行：`  [项目名] › 文件:行:列 › 标题`。别的行（Listing tests、Total、空行）回 undefined。 */
export function projectOfListLine(line: string): string | undefined {
  return /^\s*\[([^\]]+)\] › /u.exec(line)?.[1];
}

/** `--list` 结尾那一行：`Total: N tests in M files`。没有回 -1。 */
export function listedTotal(output: string): number {
  return Number(/Total: (\d+) tests? in \d+ files?/u.exec(output)?.[1] ?? -1);
}

/**
 * `--list` 的输出里每个项目各列了几条（键按列出来的先后）。
 * 对不上账就回 null，调用方按「认不出」红着退出，不当成 0 条：结尾没有 Total 那行（没走到列的那一步，或者输出被截断）、
 * Total 和数出来的行数不等（行格式变了，比如前面多了别的记号）。宁可红，不悄悄漏跑一侧。
 */
export function countListedProjects(output: string): Record<string, number> | null {
  const counted: Record<string, number> = {};
  let lines = 0;
  for (const line of output.split(/\r?\n/u)) {
    const project = projectOfListLine(line);
    if (project === undefined) continue;
    counted[project] = (counted[project] ?? 0) + 1;
    lines += 1;
  }
  return listedTotal(output) === lines ? counted : null;
}

/** 一组选项：`flags` 自己占一个词；`valued` 后面跟一个词是它的值（`--选项=值` 的写法自己就是一个词）。 */
export interface OptionGroup {
  flags: readonly string[];
  valued: readonly string[];
}

/** 界面模式那几个选项：先数条数那一步要摘掉——Playwright 里 `--ui`（带了 `--ui-host`、`--ui-port` 也算）排在 `--list` 前面，会开界面等人。 */
export const UI_OPTIONS: OptionGroup = { flags: ["--ui"], valued: ["--ui-host", "--ui-port"] };
/**
 * 点名项目的选项：正式跑的每趟摘掉——跑哪几个项目由这里按条数点名（精确名字）。人写的通配写法留给数条数那一步，
 * Playwright 自己认（R-03）。
 */
export const PROJECT_OPTIONS: OptionGroup = { flags: [], valued: ["--project"] };

/**
 * 一个开关后面跟一串名字（不是只跟一个值）的选项。照 @playwright/test 1.65.1 的 program.js，只有 `--project <project-name...>`
 * 这一个：`--project chromium chromium-platform` 是它帮助里的写法，两个名字都算它的值。
 */
const LIST_VALUED = new Set(["--project"]);

/**
 * 从参数里摘掉一组选项，其余原样留着，先后不变：`--选项 值` 写法连值一起摘；`--project a b` 这种一串名字的一直摘到
 * 下一个选项；`--选项=值` 写法自己就是一个词。
 */
export function withoutOptions(args: readonly string[], group: OptionGroup): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;
    const is = (option: string): boolean => arg === option || arg.startsWith(`${option}=`);
    if (group.flags.some(is)) continue;
    const valued = group.valued.find(is);
    if (valued !== undefined) {
      // `--project x`：后面的 x 是它的值，不是过滤词。
      if (arg === valued) {
        index += 1;
        // `--project a b`：名字一直摘到下一个选项（审查 T-0104 收口 R-06，2026-12-04：只摘第一个名字，第二个被当成
        // 文件过滤词留了下来，正式跑的第一趟 No tests found、退出码 1；对账那一步是原样交给 Playwright 的，所以认得）。
        if (LIST_VALUED.has(valued)) {
          let next = args[index + 1];
          while (next !== undefined && !next.startsWith("-")) {
            index += 1;
            next = args[index + 1];
          }
        }
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}
