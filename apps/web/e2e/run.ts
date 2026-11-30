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
// Exit code: whatever Playwright returns.
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_ACCOUNTS, type Account } from "./accounts.ts";
import { freePort } from "./ports.ts";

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

// Anything given on this command line goes straight to Playwright, so part of the suite can be
// run with exactly the setup of the whole run:
//   node e2e/run.ts login.spec.ts        node e2e/run.ts -g "退出"
// A written `--` in front is dropped (2026-11-30 实弹): pnpm hands it through to the script, so
// `pnpm … e2e -- e2e/deploy.spec.ts` reached Playwright as `test -- e2e/deploy.spec.ts`; after that `--`
// Playwright applied neither the file filter nor the options behind it and ran the whole suite.
const SAFE_WORD = /^[\w@%+=:,./-]+$/u;
const QUOTABLE = /^[^"\s`$\\]*$/u;
const given = process.argv.slice(2);
const forwarded = (given[0] === "--" ? given.slice(1) : given).map((arg) => {
  if (SAFE_WORD.test(arg)) return arg;
  if (QUOTABLE.test(arg)) return `"${arg}"`;
  throw new Error(`这个参数转给 Playwright 不安全，换个写法：${arg}`);
});

const run = spawnSync(["pnpm exec playwright test", ...forwarded].join(" "), {
  stdio: "inherit",
  shell: true,
  env: {
    ...process.env,
    E2E_API_PORT: String(apiPort),
    E2E_WEB_PORT: String(webPort),
    E2E_DATA_DIR: dataDir,
  },
});
process.exitCode = run.status ?? 1;
