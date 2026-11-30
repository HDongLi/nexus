// 试用启动器的两个维护动作（T-0057，2026-11-30）：空跑和重置 admin 的口令。从 trial-start.ts 拆出来只为那个文件不贴着 400 行的上限。
import { join } from "node:path";
import { resetAdminPassword } from "./trial-admin.ts";
import { resolveDataDir, resolveProjectsRoot } from "./trial-cli.ts";
import { chooseMode, defaultAssistants, deployKeyInHome, launchEnv } from "./trial-mode.ts";
import { pidsOnPort } from "./trial-procs.ts";
import { randomPassword } from "./trial-password.ts";
import { isFirstRun, isRunning, readRecord } from "./trial-record.ts";
import { ADMIN_USERNAME, loadRecord } from "./trial-start.ts";
import { homedir } from "node:os";
import { access } from "node:fs/promises";

async function fileExists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

/** 空跑：把将给服务的模式和那几项环境变量打印出来，什么都不起、什么都不写（T-0057：真机模式只验选型这一半）。 */
export async function dryRun(root: string): Promise<number> {
  const dataDir = resolveDataDir(process.env, root);
  const home = homedir();
  const keyFile = deployKeyInHome(home);
  const choice = chooseMode({
    keyExists: await fileExists(keyFile),
    homeDir: home,
    env: process.env,
    dataDir,
  });
  const record = await readRecord(dataDir);
  console.log(`\n  模式：${choice.mode}`);
  console.log(`  ${choice.note}`);
  console.log(`  钥匙文件 ${keyFile}：${(await fileExists(keyFile)) ? "在" : "不在"}`);
  console.log(`  数据目录：${dataDir}`);
  console.log(
    `  首次启动：${record.ok && isFirstRun(record.value) ? "是（会建管理员、灌演示数据、显示一次口令）" : "否（不建号、不灌数据、不显示口令）"}`,
  );
  console.log("\n  将给服务的环境变量（启动器补的这几项；你自己设的别的一律原样带过去）：");
  console.log(`    DATA_DIR=${dataDir}`);
  const given = launchEnv(process.env, choice, {
    dataDir,
    assistants: defaultAssistants(
      process.execPath,
      join(root, "modules", "sessions", "testing", "fake-assistant.ts"),
    ),
  });
  console.log(`    SERVERS_EXECUTOR=${given.SERVERS_EXECUTOR ?? "（不设，缺省 ssh）"}`);
  console.log(`    DEPLOY_KEY_FILE=${given.DEPLOY_KEY_FILE ?? "（不设）"}`);
  console.log(
    `    ASSISTANTS=${process.env.ASSISTANTS === undefined ? "内置的演示助手（只回声）" : "你自己设的，原样传下去（这里不展开）"}`,
  );
  console.log(
    `    PROJECTS_ROOT=${resolveProjectsRoot(process.env, dataDir, root)}${process.env.PROJECTS_ROOT === undefined ? "（缺省）" : ""}`,
  );
  if (process.platform === "win32")
    console.log("\n  （真机模式在 Windows 上还要 PATH 上找得到 ssh；启动时平台自己会查。）");
  console.log("");
  return 0;
}

/** 给 admin 换一个新口令：服务停着的时候做，新口令只在窗口里显示一次。 */
export async function resetPasswordFlow(root: string): Promise<number> {
  const dataDir = resolveDataDir(process.env, root);
  const current = await loadRecord(dataDir);
  if (current === undefined) return 1;
  if (isFirstRun(current)) {
    console.error(`\n  管理员还没建过：双击 start.bat，第一次启动会建号并把口令显示一次。\n`);
    return 1;
  }
  // 服务还在不在，看证据，不看库目录里那个 postmaster.pid（2026-11-30 实弹：Windows 上停服务是按进程树结束，
  // 那个文件会留下来，而服务自己下一次照样开得了——拿它当「库在被用」会让重置口令在几乎每次停服务之后都走不通）。
  // 证据两样：记录里这一轮还没记下「停了」；上一次的后端端口上还有人在听。
  const listening = current.running === undefined ? [] : await pidsOnPort(current.running.apiPort);
  if (isRunning(current) || listening.length > 0) {
    console.error("\n  服务还在跑：先双击 stop.bat 停掉，再重置口令。\n");
    return 1;
  }
  const password = randomPassword();
  const reset = await resetAdminPassword(root, dataDir, password, ADMIN_USERNAME);
  if (!reset.ok) {
    console.error(`\n  重置没成：${reset.reason}\n`);
    return 1;
  }
  console.log(
    `\n  ${ADMIN_USERNAME} 的口令换成了 ${password}。只显示这一次，登录后请点侧栏底部的账号按钮，在「修改口令」里换成你自己的。\n`,
  );
  return 0;
}
