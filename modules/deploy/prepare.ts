import type { ReleaseJob } from "./commands.ts";
import { readDeclaration } from "./declaration.ts";
import { remotePaths } from "./remote.ts";
import type { ReleaseRow } from "./repo.ts";
import { StepFailure } from "./sentences.ts";
import type { DeployContext } from "./shared.ts";

/**
 * 发起时读好的、七步里要用的：绑定、连接档案、应用根目录、远端路径、这个提交的声明。
 * （从 steps.ts 拆出来只为每个文件不超 400 行；七步的骨架和启动对账都用它。）
 * 任何一样拿不到都当取码这一步失败（线上没动，服务器上什么都还没做）——发布记录不能停在 running 等下一次重启。
 * 启动对账也用它（那一条在途的发布同样要这些）。
 */
export async function prepare(ctx: DeployContext, release: ReleaseRow): Promise<ReleaseJob> {
  if (release.bindingId === null) throw new StepFailure("这条绑定已经不在了");
  const binding = await ctx.deps.repo.bindingById(ctx.deps.db, release.bindingId);
  if (binding === undefined) throw new StepFailure("这条绑定已经不在了");
  const connection = await ctx.deps.servers.connectionOf(release.serverId);
  if (connection === undefined) throw new StepFailure("这台服务器没有配连接档案");
  const facts = await ctx.deps.servers.factsOf(release.serverId);
  if (facts === undefined || facts.appRoot === "") {
    throw new StepFailure("这台服务器没有配应用根目录");
  }
  let paths;
  try {
    paths = remotePaths(facts.appRoot, release.projectId, release.id);
  } catch {
    throw new StepFailure("这台服务器的应用根目录不合成式");
  }
  const declaration = await readDeclaration(
    ctx.deps.git,
    ctx.deps.repoPathOf(release.projectId),
    release.commit,
    (err) => ctx.deps.log.warn({ err, releaseId: release.id }, "读部署声明没有成"),
  );
  if (!declaration.ok) throw new StepFailure("要发的提交里读不出部署声明");
  return {
    releaseId: release.id,
    projectId: release.projectId,
    connection,
    release,
    binding,
    declaration: declaration.value,
    appRoot: facts.appRoot,
    paths,
    switched: false,
    version: "",
  };
}
