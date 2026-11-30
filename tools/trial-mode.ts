// 试用启动器的模式判定（T-0057，2026-11-30 晚定：真机模式为主、演示模式兜底）。
// 纯函数：输入只有三样——用户目录里那把钥匙在不在、用户自己的环境变量、数据目录；不碰文件、不碰网络，单元测试表驱动。
// 真机模式是产品负责人用的主路径：钥匙在用户目录的 .nexus2 下，那个文件和服务器地址都不进仓。
import { join } from "node:path";

/** 三种模式：真机（缺省的 ssh 执行器 + 用户目录的钥匙）、演示（仓里的假服务器 + 一把随机的演示钥匙）、自定义（用户自己设了）。 */
export type Mode = "real" | "demo" | "custom";

/** 这一轮启动器要补进环境的那两项；自定义模式一项都不补。 */
export interface ModeEnv {
  SERVERS_EXECUTOR?: string;
  DEPLOY_KEY_FILE?: string;
}

export interface ModeChoice {
  mode: Mode;
  env: ModeEnv;
  /** 窗口里说明这一句。 */
  note: string;
}

/** 用户目录下放钥匙和本机说明的地方。 */
export function deployKeyInHome(homeDir: string): string {
  return join(homeDir, ".nexus2", "deploy-key");
}

export function localNotesInHome(homeDir: string): string {
  return join(homeDir, ".nexus2", "README.txt");
}

/** 演示模式的钥匙文件：数据目录里，内容随机、不入仓（数据目录本身不入仓）。 */
export function demoKeyFile(dataDir: string): string {
  return join(dataDir, "trial-deploy-key");
}

const isSet = (value: string | undefined): boolean => value !== undefined && value !== "";

/**
 * 判模式。规则（任务卡 T-0057 的两条验收）：
 * - 用户自己设了 SERVERS_EXECUTOR 或 DEPLOY_KEY_FILE：原样传下去、不覆盖，也不替他选模式。空串按没设（同配置的口径）。
 * - 用户目录下有 .nexus2/deploy-key：真机模式，DEPLOY_KEY_FILE 指向它，不设 SERVERS_EXECUTOR（缺省 ssh）。
 * - 都没有：演示模式，SERVERS_EXECUTOR=fake、DEPLOY_KEY_FILE 指到数据目录里那把随机的演示钥匙。
 */
export function chooseMode(input: {
  keyExists: boolean;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  dataDir: string;
}): ModeChoice {
  const { env } = input;
  if (isSet(env.SERVERS_EXECUTOR) || isSet(env.DEPLOY_KEY_FILE)) {
    const own = [
      ...(isSet(env.SERVERS_EXECUTOR) ? [`SERVERS_EXECUTOR=${env.SERVERS_EXECUTOR ?? ""}`] : []),
      ...(isSet(env.DEPLOY_KEY_FILE) ? [`DEPLOY_KEY_FILE=${env.DEPLOY_KEY_FILE ?? ""}`] : []),
    ].join("，");
    return {
      mode: "custom",
      env: {},
      note: `你自己设了 ${own}：启动器原样传下去，不替你选模式。`,
    };
  }
  if (input.keyExists) {
    return {
      mode: "real",
      env: { DEPLOY_KEY_FILE: deployKeyInHome(input.homeDir) },
      note: "真机模式：连的是你登记的服务器，用的是你用户目录 .nexus2 下的钥匙。",
    };
  }
  return {
    mode: "demo",
    env: { SERVERS_EXECUTOR: "fake", DEPLOY_KEY_FILE: demoKeyFile(input.dataDir) },
    note: "演示模式：连服务器用的是内置的假服务器，不会碰任何真机器。",
  };
}

/** 内置的演示助手：只回声，任务模式下认几个暗号（见试用指引）。用户没设 ASSISTANTS 时用它，AI 会话和任务队列才有东西可试。 */
export function defaultAssistants(node: string, fakeAssistantScript: string): string {
  return JSON.stringify([
    {
      id: "fake",
      name: "演示助手（内置）",
      command: [node, fakeAssistantScript],
      env: { FAKE_TASK_MODE: "1" },
    },
  ]);
}

/**
 * 起服务时给 tools/dev.ts 的环境变量：用户的一律原样带过去，启动器补 DATA_DIR（绝对路径）、模式那两项、
 * 没设过的 ASSISTANTS。用户的赢：ASSISTANTS 只在没设时才补；模式那两项自定义模式下本来就不补。
 */
export function launchEnv(
  base: NodeJS.ProcessEnv,
  choice: ModeChoice,
  extra: { dataDir: string; assistants: string },
): NodeJS.ProcessEnv {
  return {
    ...base,
    DATA_DIR: extra.dataDir,
    ...choice.env,
    ASSISTANTS: base.ASSISTANTS ?? extra.assistants,
  };
}
