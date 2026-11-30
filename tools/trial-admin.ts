// 试用启动器怎么建第一个管理员、怎么重置它的口令（T-0057，2026-11-30）。
// 两条路都和仓里现成的建账号脚本同一种形状：在 apps/api 下起一个 node，口令走标准输入的第一行，
// 不进命令行参数（会留在 shell 的历史里和进程列表里），不写日志。服务都没起，库是空的或是停着的。
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";

export type AdminOutcome = { ok: true } | { ok: false; reason: string; taken: boolean };

/** 进程内的库开着的时候这个文件在（同 create-user.ts 的认法）；第一行是一个假的过程号，只看文件在不在。 */
export async function embeddedDbInUse(dataDir: string): Promise<boolean> {
  return access(join(dataDir, "pgdata", "postmaster.pid")).then(
    () => true,
    () => false,
  );
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 起一个 node，把口令从标准输入送进去，等到它结束。口令只在管道里，两头都不记。 */
function runWithPassword(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  password: string,
): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (err) => resolve({ code: null, stdout, stderr: String(err) }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    // 标准输入是管道，脚本才肯读（终端里它直接算用法不对）。
    child.stdin.end(`${password}\n`);
  });
}

/**
 * 建第一个管理员：经 create-user.ts（规格 I-46 到 I-48 的那一条命令），不是自己往库里写。
 * 用户名已经存在时不算故障：记录文件丢了、库还在的场合就是这样，交回 taken，调用方照实说。
 */
export async function createAdmin(
  root: string,
  dataDir: string,
  password: string,
  username: string,
): Promise<AdminOutcome> {
  const ran = await runWithPassword(
    ["src/scripts/create-user.ts", "--username", username, "--admin", "--password-stdin"],
    join(root, "apps", "api"),
    { ...process.env, DATA_DIR: dataDir },
    password,
  );
  if (ran.code === 0) return { ok: true };
  const reason = (ran.stderr.trim() || ran.stdout.trim() || `退出码 ${String(ran.code)}`).split(
    "\n",
  )[0];
  return { ok: false, reason: reason ?? "", taken: /已经存在|username_taken/u.test(ran.stderr) };
}

/**
 * 重置 admin 的口令。仓里没有这样的脚本，也不为一个试用工具往 apps/api 里加文件：把一段很短的程序交给
 * `node --input-type=module -e`，工作目录放在 apps/api 下，它就按建账号脚本同一套来解析 import
 * （./src/config.ts、./src/database.ts、@nexus/identity 的出口）。做的事和「管理员重置口令」那个用例一样：
 * 换散列、删光这个账号的会话、发一条事件；只是操作者是启动器自己（actorId 记本人），所以不走那个用例的「不动自己」。
 * 程序读标准输入的第一行当口令；它不打印口令，事件里也不带（规格 I-40）。
 */
const RESET_PROGRAM = `
const chunks = [];
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) chunks.push(chunk);
const password = chunks.join("").split(/\\r?\\n/, 1)[0];
if (!password) { process.stderr.write("标准输入是空的，没有读到口令\\n"); process.exit(2); }
const { loadConfig } = await import("./src/config.ts");
const { openDatabase } = await import("./src/database.ts");
const identity = await import("@nexus/identity");
const { createEventLog } = await import("@nexus/event-log");
const database = await openDatabase(loadConfig(process.env));
try {
  const repo = identity.createIdentityRepo();
  const account = await repo.users.findByUsername(database.db, process.env.TRIAL_RESET_USERNAME ?? "admin");
  if (!account) { process.stderr.write("库里没有这个账号\\n"); process.exitCode = 1; }
  else {
    const hash = await identity.argon2PasswordHasher.hash(password);
    const at = new Date();
    await database.db.transaction(async (tx) => {
      await repo.users.updatePasswordHash(tx, account.id, hash, at);
      const revoked = await repo.sessions.deleteAllForUser(tx, account.id);
      await createEventLog({ db: database.db }).emit({
        type: identity.USER_PASSWORD_RESET,
        source: "identity",
        subject: account.username,
        payload: { userId: account.id, actorId: account.id, revokedSessions: revoked },
        occurredAt: at.toISOString(),
        traceId: "trial-reset-password",
      }, tx);
    });
    process.stdout.write("reset " + account.username + "\\n");
  }
} finally {
  await database.close();
}
`;

export async function resetAdminPassword(
  root: string,
  dataDir: string,
  password: string,
  username: string,
): Promise<AdminOutcome> {
  const ran = await runWithPassword(
    ["--input-type=module", "-e", RESET_PROGRAM],
    join(root, "apps", "api"),
    {
      ...process.env,
      DATA_DIR: dataDir,
      TRIAL_RESET_USERNAME: username,
    },
    password,
  );
  if (ran.code === 0) return { ok: true };
  const reason = (ran.stderr.trim() || `退出码 ${String(ran.code)}`).split("\n").at(-1) ?? "";
  return { ok: false, reason, taken: false };
}
