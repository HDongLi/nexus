import type { DeployContext } from "./shared.ts";

/**
 * 删除工程前工程模块要问的那一句（2026-12-02，设计 08「模块边界」；规格 P-40 的 c，工程规格）：
 * 「这个工程有几条启用中的绑定、几次没结束的发布」。只读库：不跑 git、不调执行器、不挂路由、不判可见性
 * （问的人是工程模块，它已经判过）。返回值的形状由工程模块定（ProjectDeletionChecks.bindings），这里结构相同即可。
 * 发布模块已经依赖工程模块的出口，工程模块反过来 import 它就成环——所以是「工程模块定形状，组合根接线」。
 * 两句用发布模块自己的连接，不进工程模块的事务；检查和事务之间那一点窗口由库把关（设计 08「用例的次序」第 5 步）。
 */
export async function projectDeletionCheck(
  ctx: DeployContext,
  projectId: string,
): Promise<{ enabledBindings: number; runningReleases: number }> {
  const { db, repo } = ctx.deps;
  const [enabledBindings, runningReleases] = await Promise.all([
    repo.countEnabledBindings(db, projectId),
    repo.countRunningReleases(db, projectId),
  ]);
  return { enabledBindings, runningReleases };
}
