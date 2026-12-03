import type { FakeFiles, FakeServerExecutor } from "@nexus/deploy";
import { createFakeServerExecutor } from "@nexus/deploy";
import type { Executor } from "@nexus/servers";
import { createFakeExecutor } from "@nexus/servers";
import { declaration, type DeployStage } from "./deploy-stage.ts";
import { bindingIdOf, logRows, releaseIdOf, releaseRow } from "./deploy-tables.ts";
import { fresh, ownHost } from "./deploy-flow.ts";
import { dumpWarnings } from "./kit.ts";

/**
 * 发布模块量测的公用件（2026-12-01 T-0059）：记下「远端那一条 true 回来了」的时刻的执行器、备好一个工程、
 * 绑一台服务器、发过两版。只有 *.perf.test.ts 会 import 它（deploy-perf.perf.test.ts、deploy-perf-rollback.perf.test.ts）。
 * 这里不放断言：备现场时哪一步不对就直接抛，量测文件红了看得到是哪一句。
 */

/**
 * 远端那一条 true 回来的墙钟时刻。预检把它排在最后（本地没有原因才连远端），之后发起就只剩落库的事务和回应——
 * 所以「true 回来到收到回应」这一段落住了落库那一段（外加一句只读和回应的序列化），是它的上界。
 */
export interface TrueMark {
  at: number;
}

function marked(inner: Executor, mark: TrueMark): Executor {
  return {
    get configured(): boolean {
      return inner.configured;
    },
    async run(target, command, options) {
      const result = await inner.run(target, command, options);
      if (command.length === 1 && command[0] === "true") mark.at = performance.now();
      return result;
    },
    upload: (target, localPath, remotePath, options) =>
      inner.upload(target, localPath, remotePath, options),
    download: (target, remotePath, localPath, options) =>
      inner.download(target, remotePath, localPath, options),
  };
}

/**
 * 自己的一份假服务器（套自己的假执行器），外面再包一层记时刻的：交给现场的两个选项（fake、executor）。
 * 现场缺省那份的执行器是它在里面建的，包不进去。假服务器这里用真时钟、真定时器：量测不编排挂起，它的定时器
 * 从来用不上；时钟只盖在「第几秒」那种留痕上。给了 files 就落真目录。
 */
export function instrumentedFake(files: FakeFiles | undefined): {
  fake: FakeServerExecutor;
  executor: Executor;
  mark: TrueMark;
} {
  const base = createFakeExecutor();
  const fake = createFakeServerExecutor({
    base: base.executor,
    ...(files === undefined ? {} : { files }),
  });
  const mark: TrueMark = { at: 0 };
  return { fake, executor: marked(fake.executor, mark), mark };
}

/** 一个备好的工程：编号和此刻默认分支的提交。 */
export interface SeededProject {
  projectId: string;
  head: string;
}

/** 甲建一个工程、推上声明（和别的文件），回编号和此刻默认分支的提交。 */
export async function seedProject(
  stage: DeployStage,
  prefix: string,
  declarationText: string,
  extra: Record<string, string> = {},
): Promise<SeededProject> {
  const projectId = await stage.alice.newProject(fresh(`${prefix}-proj`));
  const head = await stage.pushFiles(projectId, {
    "nexus.deploy.json": declarationText,
    "README.md": `# ${prefix}\n`,
    ...extra,
  });
  return { projectId, head };
}

/** 管理员登记一台（自己的主机名）并把工程绑上去，回两个编号。一台主机一个工程：第一次切换才量得了真目录。 */
export async function bindNew(
  stage: DeployStage,
  projectId: string,
  prefix: string,
): Promise<{ serverId: string; bindingId: string }> {
  const serverId = await stage.chief.server(fresh(`${prefix}-srv`), {
    connection: ownHost(prefix),
  });
  const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
  return { serverId, bindingId };
}

/**
 * 一条发布的下场，摊开成一句话：状态、原因、七步的结局、日志行、应用的 warn 和 error。
 * 量测只认发成了的发布；红的时候把这句话放进断言，一眼看得到败在哪一步（同 deploy-real-dirs 的办法）。
 */
export async function outcomeOf(stage: DeployStage, id: string): Promise<string> {
  const row = await releaseRow(stage.db, id);
  const lines = await logRows(stage.db, id);
  const steps = (row?.steps ?? [])
    .map((step) => `${step.name}:${step.status}${step.reason === "" ? "" : `（${step.reason}）`}`)
    .join(" ");
  return [
    `${row?.status ?? "(没有记录)"} ${row?.reason ?? ""}`,
    steps,
    lines.map((line) => line.text).join(" / "),
    dumpWarnings(stage.app),
  ].join("｜");
}

/** 发过两版的绑定（甲、乙，启动命令不同）：线上是乙。回退的预检和一键回退要先有它才有目标。 */
export interface TwoVersions {
  projectId: string;
  serverId: string;
  bindingId: string;
  first: string;
  second: string;
}

async function releaseOk(stage: DeployStage, bindingId: string): Promise<void> {
  const id = releaseIdOf(await stage.alice.release(bindingId));
  await stage.settled();
  const outcome = await outcomeOf(stage, id);
  if (!outcome.startsWith("succeeded")) {
    throw new Error(`备现场的那条发布没有发成：${outcome}`);
  }
}

export async function twoVersions(stage: DeployStage, prefix: string): Promise<TwoVersions> {
  const projectId = await stage.alice.newProject(fresh(`${prefix}-proj`));
  const first = await stage.pushFiles(projectId, {
    "nexus.deploy.json": declaration({ start: "node dist/old.js" }),
    "README.md": `# ${prefix}\n`,
  });
  const { serverId, bindingId } = await bindNew(stage, projectId, prefix);
  await releaseOk(stage, bindingId);
  const second = await stage.pushFiles(projectId, {
    "nexus.deploy.json": declaration({ start: "node dist/new.js" }),
  });
  await releaseOk(stage, bindingId);
  return { projectId, serverId, bindingId, first, second };
}
