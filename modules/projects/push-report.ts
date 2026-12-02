import { GIT_PUSHED, type PushTarget } from "./events.ts";
import { parsePushCommands } from "./pkt-line.ts";
import type { ProjectRecord } from "./repo.ts";
import { projectRepoPath } from "./repository.ts";
import type { ProjectsContext } from "./shared.ts";

/**
 * 推送落定情况与事件（设计 07「推送事件与直推默认分支撞上沙盒合入」，规格 GA-21、GA-22、GA-24，2026-12-02）。
 * 只在 `git-receive-pack` 那次请求以成功收场之后调。推送已经落进裸仓库，这一步没有写入、不进事务；
 * 事件写不进去只记错误日志，不改这次请求的结果。
 */

/** 读引用清单那一次 git 的超时：GitRunner 的缺省是 30 秒，这里只读一次，够用。 */
const DELETED = "0".repeat(40);

export interface PushReportInput {
  project: ProjectRecord;
  /** 令牌所属账号的编号。 */
  actorId: string;
  tokenId: string;
  /** 推送请求的开头（至多 64 KiB），第 5 步留下的。 */
  prefix: Uint8Array;
  /** 这次请求的请求号，进事件的 traceId。 */
  traceId: string;
}

export async function recordPush(ctx: ProjectsContext, input: PushReportInput): Promise<void> {
  const { deps } = ctx;
  const target = { projectId: input.project.id, slug: input.project.slug };
  const warn = (step: string, err?: unknown) =>
    deps.log?.warn(
      { requestId: input.traceId, ...target, step, ...(err === undefined ? {} : { err }) },
      "推送事件不带引用清单",
    );
  // 目标引用从请求体的命令表来；读不出一个完整的命令表（签名推送、不认识的形状）就两个键都不带。
  const commands = parsePushCommands(input.prefix);
  if (commands === undefined) {
    warn("push_commands");
  }
  // 一条命令都没有的不是推送：git 推大包之前会先发一个只有 flush 的请求探路（http.postBuffer 1 MiB 以上时），
  // receive-pack 读到 flush 就正常退出。它不是「推上去什么都没变」，不记（2026-12-02 集成测试实弹）。
  if (commands !== undefined && commands.length === 0) return;
  // 落定情况从裸仓库读一次引用清单来比：引用现在的值等于 after 的落定了；删除的引用已经不在的落定了；其余没落定。
  const outcome =
    commands === undefined
      ? undefined
      : await readOutcome(deps.git, projectRepoPath(deps.root, input.project.id), commands).catch(
          (err: unknown) => {
            warn("for_each_ref", err);
            return undefined;
          },
        );
  await ctx.emit(
    undefined,
    GIT_PUSHED,
    input.project.id,
    {
      ...target,
      actorId: input.actorId,
      tokenId: input.tokenId,
      ...(outcome === undefined ? {} : outcome),
    },
    input.traceId,
  );
}

async function readOutcome(
  git: ProjectsContext["deps"]["git"],
  repoPath: string,
  commands: readonly { before: string; after: string; ref: string }[],
): Promise<{ applied: PushTarget[]; rejected: PushTarget[] }> {
  // 引用名和提交号之间用 NUL 分开：引用名里可以有空格之外的任何字节，换行不行，提交号是四十位十六进制。
  const { stdout } = await git.run([
    "--git-dir",
    repoPath,
    "for-each-ref",
    "--format=%(refname)%00%(objectname)",
  ]);
  const current = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const separator = line.indexOf("\0");
    if (separator > 0) current.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  const applied: PushTarget[] = [];
  const rejected: PushTarget[] = [];
  for (const { before, after, ref } of commands) {
    const now = current.get(ref);
    const settled = after === DELETED ? now === undefined : now === after;
    (settled ? applied : rejected).push({ ref, before, after });
  }
  return { applied, rejected };
}
