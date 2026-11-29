import { access, constants, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * 配了部署钥匙时的启动检查（规格 RL-14；设计 06a「配置」与「开发机上没有 ssh 可执行文件」，2026-11-30 T-0049）。
 * 排在连库之前，同工程仓库根目录的先例（projects-root.ts）：配置的错在启动时说，不留到第一个请求。
 *
 * 平台从头到尾不读钥匙的内容（设计 06a 裁决第 5 题）：钥匙交给 ssh（-i），这里只查三样——
 * 文件在、读得到；POSIX 上权限只给运行平台的那一个用户（别人能读的钥匙 ssh 自己也会拒绝，
 * 不如启动时说清怎么改）；用真执行器时 PATH 上找得到 ssh。
 */

/** 平台自己的 known_hosts：<DATA_DIR>/ssh/known_hosts，由数据目录派生，不另设配置项（设计 06a「配置」）。 */
export function sshKnownHostsFile(dataDir: string): string {
  return join(dataDir, "ssh", "known_hosts");
}

export interface DeployKeyCheckInput {
  /** 配置项 DEPLOY_KEY_FILE。 */
  keyFile: string;
  /** 配置项 DATA_DIR。 */
  dataDir: string;
  /**
   * 用的是不是真执行器。假执行器（SERVERS_EXECUTOR=fake）从不起 ssh、也不写 known_hosts，
   * 所以那两条只在真执行器时查：端到端在没有装 ssh 的机器上也起得来（设计 06a：第一波没有任何测试需要装着 ssh）。
   */
  realExecutor: boolean;
}

export async function checkDeployKey(input: DeployKeyCheckInput): Promise<void> {
  try {
    await access(input.keyFile, constants.R_OK);
  } catch (err) {
    // 点名是哪一项配的：Node 只报路径和系统的那句话，不说它是哪个配置项来的。
    throw new Error(`部署钥匙文件读不到（DEPLOY_KEY_FILE=${input.keyFile}）`, { cause: err });
  }
  const stats = await stat(input.keyFile);
  if (!stats.isFile()) {
    throw new Error(
      `部署钥匙文件不是一个文件（DEPLOY_KEY_FILE=${input.keyFile}）：要指到钥匙文件本身`,
    );
  }
  // Windows 的 stat 报不出这种权限位（文件一律是 666），这条只在 POSIX 上查。
  if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) {
    throw new Error(
      `部署钥匙文件的权限太宽，同组的或别的用户也能读它（DEPLOY_KEY_FILE=${input.keyFile}）：` +
        `改成只给运行平台的那一个用户——chmod 600 ${input.keyFile}`,
    );
  }
  if (!input.realExecutor) return;
  if (!(await executableOnPath("ssh"))) {
    throw new Error(
      "配了部署钥匙（DEPLOY_KEY_FILE），但 PATH 上找不到 ssh 可执行文件：装 OpenSSH 客户端，或者去掉这项配置",
    );
  }
  try {
    // known_hosts 的文件本身由 ssh 第一次连的时候写（accept-new），平台只把目录备好。
    await mkdir(join(input.dataDir, "ssh"), { recursive: true });
  } catch (err) {
    throw new Error(`放 known_hosts 的目录建不出来（${sshKnownHostsFile(input.dataDir)}）`, {
      cause: err,
    });
  }
}

/**
 * 按 PATH 逐目录找一个可执行文件（Windows 认 PATHEXT），纯文件系统检查，一个子进程都不起。
 * 同会话模块核对助手可用性的做法（设计 06a 的原话），那边的不出口，所以这里照写一份。
 */
async function executableOnPath(executable: string): Promise<boolean> {
  const separator = process.platform === "win32" ? ";" : ":";
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((ext) => ext !== "")
      : [""];
  for (const dir of (process.env.PATH ?? "").split(separator)) {
    if (dir === "") continue;
    for (const ext of exts) {
      const found = await access(join(dir, `${executable}${ext}`)).then(
        () => true,
        () => false,
      );
      if (found) return true;
    }
  }
  return false;
}
