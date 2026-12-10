// Runs the end-to-end suite: find free ports, start from an empty database, create the test
// accounts, hand over to Playwright.
// 2026-11-26. This lives outside playwright.config.ts on purpose. Playwright loads that file
// again in every worker process, so anything decided there is decided several times and can come
// out differently each time: on the first run the runner started the page on one port and the
// workers aimed the browser one port higher. Decisions made here reach every process through
// the environment, which is the one thing they all share.
//
//   pnpm --filter @nexus/web e2e                     the whole suite
//   pnpm --filter @nexus/web e2e deploy.spec.ts      one spec, with the whole run's setup
//   node e2e/run.ts -g "退出"                         from apps/web, by title
//
// Exit code: whatever Playwright returns; 1 when the command line matched no test in any project.
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_ACCOUNTS, type Account } from "./accounts.ts";
import { freePort } from "./ports.ts";
import {
  NO_DEPS,
  PROJECT_OPTIONS,
  UI_OPTIONS,
  countListedProjects,
  planFrom,
  withoutOptions,
  type Pass,
} from "./run-plan.ts";

// ---- The command line ----
// Anything given on this command line goes straight to Playwright, so part of the suite can be
// run with exactly the setup of the whole run:
//   node e2e/run.ts login.spec.ts        node e2e/run.ts -g "退出"
// A written `--` in front is dropped (2026-11-30 实弹): pnpm hands it through to the script, so
// `pnpm … e2e -- e2e/deploy.spec.ts` reached Playwright as `test -- e2e/deploy.spec.ts`; after that `--`
// Playwright applied neither the file filter nor the options behind it and ran the whole suite.
const SAFE_WORD = /^[\w@%+=:,./-]+$/u;
const QUOTABLE = /^[^"\s`$\\]*$/u;
const given = process.argv.slice(2);
const words = given[0] === "--" ? given.slice(1) : given;
const quoted = (args: readonly string[]): string[] =>
  args.map((arg) => {
    if (SAFE_WORD.test(arg)) return arg;
    if (QUOTABLE.test(arg)) return `"${arg}"`;
    throw new Error(`这个参数转给 Playwright 不安全，换个写法：${arg}`);
  });

/**
 * 选项目（2026-12-03 T-0096，设计 12「端到端」的「单独排」；2026-12-04 按审查 T-0104 复核的 R-01 到 R-03 改成先数条数）。
 * 安检的走查住在自己的项目里（chromium-platform），等另一个项目（chromium）全跑完再跑，靠的是 playwright.config.ts 里的 dependencies。
 * 同一个命令里带上两个项目时，被依赖的那个（chromium）对命令行的过滤免疫：文件过滤词不过滤它（2026-12-03 两次实弹：只传
 * inspection.spec.ts，chromium 的 119 条照样全跑）；只带 -g 时它整套加回来（审查 T-0104 D-01 实测：`-g 自检` 列出 124 条）。
 * 所以带了参数就按项目分开跑：每趟只点名一个项目、带 --no-deps，命令行上的过滤词和 -g 对这一趟全部起作用。
 *
 * 跑哪几趟不在这里猜。第一版靠读命令行上的词来猜，猜错过三回（2026-12-04 复核实测）：标题打错时两趟都没命中、照样绿着退出（R-01）；
 * `.spec.ts` 这种宽过滤词被当成碰不到安检那一份，那一份被悄悄跳过（R-02）；`--project=chromium-plat*` 认不出是在点安检那一份，
 * 主项目整套先跑（R-03）。现在是起任何服务之前先让 Playwright `--list` 一遍，列出来的每个项目各一趟，匹配是 Playwright 自己的事。
 * - 不带任何参数（整套、L3）：不选，两个项目一起交给 Playwright，先后由 dependencies 保证；
 * - 带了参数：条数是 0 的项目不跑；一个都没命中就退出码 1、说一句「没有命中」；人自己点的项目（含通配写法）原样交给 Playwright 认，
 *   认不出（名字打错）它自己会红，原话转出来。
 * 纯逻辑在 run-plan.ts（有单元测试钉着，run-plan.unit.ts）；这里只管起进程。
 */
function askPlaywright(): Pass[] {
  // 界面模式的选项不带给这一步（Playwright 里它排在 --list 前面，会开界面等人）；人点的项目原样带着，Playwright 自己认。
  const asked = quoted(withoutOptions(words, UI_OPTIONS));
  const listed = spawnSync(
    ["pnpm exec playwright test --list --reporter=list", NO_DEPS, ...asked].join(" "),
    { encoding: "utf8", shell: true },
  );
  const output = `${listed.stdout ?? ""}${listed.stderr ?? ""}`;
  if (listed.status !== 0) {
    // Playwright 自己红着回了（「No tests found」「Project(s) … not found」、用例文件加载不了）：原话转出来，不往下跑。
    console.error(
      `这一行参数在 Playwright 那里没列出任何用例，什么都没跑（多半是标题、文件名或项目名打错）：${words.join(" ")}\n${output.trim()}`,
    );
    process.exit(1);
  }
  const counted = countListedProjects(output);
  if (counted === null) {
    console.error(
      `认不出 Playwright 列出来的清单，不敢往下跑（宁可红，不悄悄漏跑一侧）：\n${output.trim()}`,
    );
    process.exit(1);
  }
  const plan = planFrom(counted);
  const summary = Object.entries(counted)
    .map(([project, count]) => `${project} ${String(count)} 条`)
    .join("、");
  if (plan.kind === "none") {
    console.error(`这一行参数没有命中任何用例，什么都没跑：${words.join(" ")}`);
    process.exit(1);
  }
  // 走标准错误：人给的报告器（--reporter=json 这些）往标准输出写，这里不掺一行进去。
  console.warn(`这一行参数命中：${summary}；分 ${String(plan.passes.length)} 趟跑。`);
  return plan.passes;
}
/** 每趟加在 Playwright 命令行最前面的选项。整套那一条路（完全不带参数）什么也不加。 */
const passes: string[][] = words.length === 0 ? [[]] : askPlaywright().map((pass) => pass.options);
// 正式跑的时候项目由上面按趟点名，人写的 --project 不再转下去（通配写法 Playwright 认过了）。
const forwarded = quoted(withoutOptions(words, PROJECT_OPTIONS));

const dataDir = join(tmpdir(), "nexus-e2e");
// 部署钥匙文件的记号：一行固定的字，不是钥匙（设计 06a「端到端」，2026-11-30 T-0050）。平台从头到尾不读它的内容，
// 只查文件在、读得到；写它的位置就是 playwright.config.ts 交给后端的 DEPLOY_KEY_FILE。
const DEPLOY_KEY_MARK = "nexus-e2e-not-a-key";
try {
  // Every run starts from an empty database, so "migrations replay on an empty database" is part
  // of every end-to-end run.
  rmSync(dataDir, { recursive: true, force: true });
} catch (error) {
  console.warn(
    `清不掉上一次的端到端数据库 ${dataDir}：${String(error)}。多半是上一次的后端还没退出。`,
  );
}

/**
 * The database is empty, so nobody can sign in yet. Create the test accounts with the same
 * command an administrator uses (spec I-46). This has to happen before the API process starts:
 * the development database is embedded and only one process can have it open; created while the
 * service is running, the script would print "created" and the service would never know the
 * account. Same DATA_DIR as the service, so it is the same database. Nothing touches
 * apps/api/.data.
 */
function createAccount(account: Account): void {
  const created = spawnSync(
    process.execPath,
    [
      "src/scripts/create-user.ts",
      "--username",
      account.username,
      ...(account.admin ? ["--admin"] : []),
      "--password-stdin",
    ],
    {
      cwd: join(import.meta.dirname, "..", "..", "api"),
      // The password goes in on standard input: never on a command line, where it would linger.
      input: `${account.password}\n`,
      encoding: "utf8",
      env: { ...process.env, DATA_DIR: dataDir },
    },
  );
  if (created.status !== 0) {
    console.error(`建测试账号 ${account.username} 没建成（退出码 ${created.status}）：`);
    console.error(created.stderr.trim());
    process.exit(1);
  }
}
for (const account of ALL_ACCOUNTS) createAccount(account);

/**
 * The deploy key file, written before the API starts (design 06a, 2026-11-30 T-0050). The servers
 * spec verifies connections through the in-repo fake executor, and the platform's real boot path
 * checks this file when DEPLOY_KEY_FILE is set: it exists, it is readable, and on POSIX only the
 * platform's own user may read it. That last check is skipped on Windows and the development
 * machine is Windows, so a file written with the default mode (0644) would pass here every time
 * and fail on the Linux runner with "权限太宽" at startup. Hence the explicit mode: 0600 survives
 * the usual umask, and Node ignores it on Windows apart from the write bit. The content is a fixed
 * marker, never a key; nothing reads it back.
 */
function writeDeployKey(): void {
  writeFileSync(join(dataDir, "deploy-key"), `${DEPLOY_KEY_MARK}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}
writeDeployKey();

// The page port is probed after the API port is known, starting one above it. Probing both from
// fixed starting points can hand the same port to both: nothing listens yet while probing.
const apiPort = await freePort(4260);
const webPort = await freePort(apiPort + 1);
// 安检的走查要把模型层的地址填成仓里的假模型层（设计 12「端到端」，2026-12-03 T-0096）。它由 playwright.config.ts
// 当第三个服务起，端口在这里探一次（接在页面端口后面，同一个理由），经环境带进去。
const modelPort = await freePort(webPort + 1);
// 数据页的走查要把「工程的网页」挂在页面自己的源下的一个子路径（设计 09「端到端」，2026-12-04 T-0090）：
// 那个服务由小抄在 Playwright 的工人里起（e2e/data-jobs-kit.ts），页面服务器的开发代理把子路径转给它（vite.config.ts）。
// 端口在这里探一次（接在模型层端口后面，同一个理由），经环境带进去：两头读的是同一个变量。
const projectPort = await freePort(modelPort + 1);
// AI 网关的走查需要仓内假 OpenAI/Ollama 上游（设计 P5「Wave 2 并行任务拆分」，2026-12-07 W2-P5-FE）：
// 由 playwright.config.ts 当第四个服务拉起，端口在这里探一次（接在工程页端口后面），经环境带进去。
const aiUpstreamPort = await freePort(projectPort + 1);
// OpenHands 助手与双通道工作台走查需要仓内假 OpenHands Agent Server（2026-12-10 T-0114 设计 1A §6.3 / 1B §6）：
// 由 playwright.config.ts 当第五个服务拉起，端口在这里定一次，经环境带进去。
const openhandsPort = await freePort(aiUpstreamPort + 1);

const env = {
  ...process.env,
  E2E_API_PORT: String(apiPort),
  E2E_WEB_PORT: String(webPort),
  E2E_MODEL_PORT: String(modelPort),
  E2E_PROJECT_PORT: String(projectPort),
  E2E_AI_UPSTREAM_PORT: String(aiUpstreamPort),
  E2E_OPENHANDS_PORT: String(openhandsPort),
  E2E_DATA_DIR: dataDir,
};
let status = 1;
for (const pass of passes) {
  const run = spawnSync(["pnpm exec playwright test", ...pass, ...forwarded].join(" "), {
    stdio: "inherit",
    shell: true,
    env,
  });
  status = run.status ?? 1;
  // 分几趟的那一种：前一趟红了后一趟不跑（和串行的一组里前面红了后面不跑同一个口径）。
  if (status !== 0) break;
}
process.exitCode = status;
