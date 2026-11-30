import type { FakeDeployCall } from "@nexus/deploy";
import { probeFakeFiles } from "@nexus/deploy";
import { createGitRunner, type GitRunner } from "@nexus/projects";
import type { Connection } from "@nexus/servers";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeployStage } from "./deploy-stage.ts";
import { declaration } from "./deploy-stage.ts";
import { bindingIdOf, releaseIdOf } from "./deploy-tables.ts";

/**
 * 发起一条发布、看它走到哪的顺手件（2026-11-30，T-0052）：几条用例共用的常量、独占的主机名、备好一个工程的 ready、
 * 假服务器收到命令的书签。现场本身在 deploy-stage.ts，直读表在 deploy-tables.ts。
 */

/** 发布记录那十五个键（规格 RL-38；failureKind 是 2026-12-01 加的，规格 RL-45 勘误）。 */
export const RELEASE_KEYS = [
  "bindingId",
  "commit",
  "createdById",
  "failureKind",
  "finishedAt",
  "id",
  "projectId",
  "reason",
  "serverId",
  "serverName",
  "startedAt",
  "status",
  "step",
  "switchedBack",
  "trigger",
];

export const STEP_ORDER = ["fetch", "build", "migrate", "switch", "restart", "health", "cleanup"];

export const BUILD = "echo building";
export const LIST = "node dist/migrate.js --pending";
export const APPLY = "node dist/migrate.js up";
/** 一份带迁移的声明：列出、执行两条命令都在声明里。 */
export const MIGRATING = declaration({
  migrations: { dir: "migrations", list: LIST, apply: APPLY },
});

let serial = 0;

/** 一个用不完的名字后缀（同一份文件里自增）。 */
export const fresh = (prefix: string): string => `${prefix}-${String((serial += 1))}`;

/**
 * 一条用例独占的一台主机：假服务器的线上状态按主机存，每条用例一个自己的主机名，别的用例的目录不会混进来。
 * 连接档案只是登记的值，假服务器不真连，主机名用什么都行。
 */
export const ownHost = (prefix: string): Connection => ({
  user: "deploy",
  host: `${prefix}-${String((serial += 1))}.example`,
  port: 22,
});

/** 这台机器做不做得到真目录那几样：模块加载时问一次（describe.skipIf 要在收集用例时就知道），问完把试出来的目录删掉。 */
const probeRoot = join(tmpdir(), `nexus-deploy-probe-${String(process.pid)}`);
export const capability = await probeFakeFiles(probeRoot).catch(() => ({
  canSymlink: false,
  canReplaceLink: false,
  hasTar: false,
  hasShell: false,
}));
await rm(probeRoot, { recursive: true, force: true }).catch(() => undefined);
/** 一次发布走完要：解包（tar）、在目录里跑命令（sh）、第一次切换（建符号链接）。 */
export const realDirs = capability.hasTar && capability.hasShell && capability.canSymlink;

export interface Ready {
  projectId: string;
  serverId: string;
  bindingId: string;
  head: string;
  host: Connection;
}

/** 甲建一个带声明的工程、管理员登记一台（自己的主机名）并绑上，回编号和此刻默认分支的提交。 */
export async function ready(
  app: DeployStage,
  prefix: string,
  declarationText = declaration(),
  connection: Connection = ownHost(prefix),
): Promise<Ready> {
  const projectId = await app.alice.newProject(fresh(`${prefix}-proj`));
  const head = await app.pushFiles(projectId, {
    "nexus.deploy.json": declarationText,
    "README.md": "# hello\n",
  });
  const serverId = await app.chief.server(fresh(`${prefix}-srv`), { connection });
  const bindingId = bindingIdOf(await app.chief.bind(projectId, serverId));
  return { projectId, serverId, bindingId, head, host: connection };
}

/** 发成过一版的绑定：再发时线上有上一版可切。head、firstRelease 都是第一次那一版的（deploy-failures、deploy-switch-receipt 共用）。 */
export async function withPrevious(
  app: DeployStage,
  prefix: string,
): Promise<Ready & { firstRelease: string }> {
  const first = await ready(app, prefix);
  const firstRelease = releaseIdOf(await app.alice.release(first.bindingId));
  await app.settled();
  return { ...first, firstRelease };
}

/** 再给默认分支加一个提交并发一次（编排由调用方先推好），回这次发布的编号。 */
export async function releaseAgain(
  app: DeployStage,
  projectId: string,
  bindingId: string,
): Promise<string> {
  await app.pushFiles(projectId, { "README.md": "# 再发一次\n" });
  const id = releaseIdOf(await app.alice.release(bindingId));
  await app.settled();
  return id;
}

/** 假服务器收到的命令的书签：书签之后的命令归这条用例（探测一轮的状态命令不算）。 */
export const mark = (app: DeployStage): number => app.fake.state.calls.length;

export const since = (app: DeployStage, at: number): FakeDeployCall[] =>
  app.fake.state.calls.slice(at).filter((call) => call.script !== "status");

export const scriptsSince = (app: DeployStage, at: number): string[] =>
  since(app, at).map((call) => call.script);

/** 等假服务器真收到某条命令再拨表：不然拨了表放不出任何定时器，用例要卡到超时才红（同 06a 的实弹）。 */
export const sawCommand = (app: DeployStage, text: string, at: number): boolean =>
  since(app, at).some((call) => call.args.some((arg) => arg.includes(text)));

/**
 * 会数的 git 执行器（规格 RL-27、RL-32 的「读路由不跑 git」）：真的照跑，只是数跑了几次。
 * 给现场装应用时传 git：工程模块和发布模块用的是同一个。
 */
export function countingGit(): { runner: GitRunner; reset(): void; count(): number } {
  const real = createGitRunner();
  let runs = 0;
  return {
    runner: {
      async run(args: readonly string[], cwd?: string) {
        runs += 1;
        return real.run(args, cwd);
      },
    },
    reset: () => {
      runs = 0;
    },
    count: () => runs,
  };
}
