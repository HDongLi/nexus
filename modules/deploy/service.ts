import type { Keepalive } from "@nexus/servers";
import { onMerged as merged, refreshAhead } from "./auto.ts";
import { projectDeletionCheck } from "./deletion.ts";
import {
  createBinding,
  filterVisible,
  removeBinding,
  setAutoRelease,
  setEnabled,
  toBinding,
  toRelease,
  visible,
  type BindingShape,
  type CreateBindingResult,
  type RemoveBindingResult,
  type UpdateBindingResult,
} from "./bindings.ts";
import { evaluate, type PreflightMode, type PreflightView } from "./preflight.ts";
import { reconcileAtBoot } from "./reconcile.ts";
import type { BindingRow, DeployedTarget, ReleaseRow } from "./repo.ts";
import { startRelease, type ReleaseHooks, type StartResult } from "./release.ts";
import type { Runner } from "./runner.ts";
import type { releaseDetailSchema, releaseSchema } from "./schemas.ts";
import { LIMITS, pruneAllRaw, type Caller, type DeployContext } from "./shared.ts";

/**
 * 门面，只做分派（设计 06b「文件怎么分」的 service.ts，2026-11-30）：路由处理函数、组合根、合入的回调都只认它。
 * 业务在各用例文件；定时器在 runner.ts 和 prober.ts。这一行到 300 行是上限，超了就拆，不调限额。
 */

export type ReleaseShape = ReturnType<typeof releaseSchema.parse>;
export type ReleaseDetailShape = ReturnType<typeof releaseDetailSchema.parse>;
export type ReleaseFilter = {
  projectId?: string | undefined;
  serverId?: string | undefined;
  status?: ReleaseShape["status"] | undefined;
};
export interface ReleasePage {
  releases: ReleaseShape[];
  nextCursor: string;
  hasMore: boolean;
}
export interface LogPage {
  lines: Array<{ seq: number; at: string; text: string }>;
  nextAfter: number;
  hasMore: boolean;
}

export interface DeployService {
  listBindings(
    caller: Caller,
    filter: { projectId?: string | undefined; serverId?: string | undefined },
  ): Promise<BindingShape[]>;
  createBinding(
    caller: Caller,
    input: { projectId: string; serverId: string },
    traceId?: string | undefined,
  ): Promise<CreateBindingResult>;
  setAutoRelease(
    caller: Caller,
    bindingId: string,
    value: boolean,
    traceId?: string | undefined,
  ): Promise<UpdateBindingResult>;
  setEnabled(
    caller: Caller,
    bindingId: string,
    value: boolean,
    traceId?: string | undefined,
  ): Promise<UpdateBindingResult>;
  removeBinding(
    caller: Caller,
    bindingId: string,
    traceId?: string | undefined,
  ): Promise<RemoveBindingResult>;
  /** 看不见和不存在都回 undefined。 */
  preflight(
    caller: Caller,
    bindingId: string,
    mode: PreflightMode,
    traceId?: string | undefined,
  ): Promise<PreflightView | undefined>;
  startRelease(
    caller: Caller,
    bindingId: string,
    traceId?: string | undefined,
  ): Promise<StartResult | undefined>;
  rollback(
    caller: Caller,
    bindingId: string,
    traceId?: string | undefined,
  ): Promise<StartResult | undefined>;
  /** 游标不是已有的编号回 bad_cursor。 */
  listReleases(
    caller: Caller,
    filter: ReleaseFilter & { cursor?: string | undefined },
  ): Promise<ReleasePage | { kind: "bad_cursor" }>;
  getRelease(caller: Caller, releaseId: string): Promise<ReleaseDetailShape | undefined>;
  readLog(caller: Caller, releaseId: string, after: number): Promise<LogPage | undefined>;
  /** 合入成功那一刻（组合根接线）：重算待发布、查自动发布。关停之后不接。 */
  onMerged(projectId: string, commit: string): Promise<void>;
  /** 听端口之前：原始输出的日志先轮换一遍，再处置每条在途的发布（规格 RL-52、RL-59）。 */
  reconcileAtBoot(): Promise<{ handled: number }>;
  /** 启动后看一眼要不要约第一轮探测。 */
  start(): Promise<void>;
  /** 关停：先停探测，再停在途的发布；不改任何发布记录的状态。 */
  shutdown(): Promise<void>;
  /** 没有在途的发布、没有在跑的探测时兑现。测试用它等，不睡固定时长。 */
  whenIdle(): Promise<void>;
  state(): { inFlight: number; stopping: boolean; probing: boolean; scheduled: boolean };
  /** 删除工程前的一句只读查询（2026-12-02，设计 08）：启用中的绑定几条、没结束的发布几次。不判可见性。 */
  projectDeletionCheck(
    projectId: string,
  ): Promise<{ enabledBindings: number; runningReleases: number }>;
  /**
   * 全部绑定，不过滤调用者（2026-12-04 T-0097，设计 13「模块边界」；规格 DM-07 点名的那一条）：停用的、没发成过的都要。
   * 数据地图的后台两个定时轮用；没有路由走它。每项同 listBindings 回的那一种。只读库。
   */
  listAllBindings(): Promise<BindingShape[]>;
  /**
   * 这个工程最近一次发成的启用中的绑定（2026-12-03 T-0089 只增，设计 09「模块边界」）：数据工单模块派工前经组合根
   * 来问，自己不读绑定表；数据地图（T-0097，DM-20）的权威库也用这一条——两条路一把尺子。只读库、不跑 git、
   * 不调执行器；没有回 undefined。并列（发成时刻相同）取绑定编号小的：repo 那一句的次序，见 DM-20。
   */
  deployedTargetOf(projectId: string): Promise<DeployedTarget | undefined>;
}

/** 探测要重估「要不要约」的四个调用点之二、三、四（建成、移除、停用、恢复之后；第一是启动）。 */
export interface DeployParts {
  runner: Runner;
  prober: Keepalive;
  hooks: ReleaseHooks;
}

export function createDeployService(ctx: DeployContext, parts: DeployParts): DeployService {
  const { db, repo } = ctx.deps;
  const { runner, prober, hooks } = parts;

  /** 按编号取一条调用者看得见的绑定：不存在和看不见都回 undefined。 */
  async function ownBinding(caller: Caller, bindingId: string): Promise<BindingRow | undefined> {
    const binding = await repo.bindingById(db, bindingId);
    return binding === undefined || !(await visible(ctx, caller, binding)) ? undefined : binding;
  }

  /** 按编号取一条调用者看得见的发布记录；服务器删了的也算看得见（历史活得比服务器久）。 */
  async function ownRelease(caller: Caller, releaseId: string): Promise<ReleaseRow | undefined> {
    const release = await repo.releaseById(db, releaseId);
    return release === undefined ||
      !(await visible(ctx, caller, release, { serverMayBeGone: true }))
      ? undefined
      : release;
  }

  async function launch(
    caller: Caller,
    bindingId: string,
    mode: PreflightMode,
    trigger: "person" | "rollback",
    traceId: string | undefined,
  ): Promise<StartResult | undefined> {
    const binding = await ownBinding(caller, bindingId);
    if (binding === undefined) return undefined;
    return startRelease(ctx, { binding, mode, trigger, actorId: caller.id, traceId }, hooks);
  }

  return {
    async listBindings(caller, filter) {
      const rows = await repo.listBindings(db, filter);
      return (await filterVisible(ctx, caller, rows)).map(toBinding);
    },
    async createBinding(caller, input, traceId) {
      const result = await createBinding(ctx, caller, input, traceId);
      // 新绑定立刻算一次待发布（没发成过的算不一样，规格 RL-32），回应里带上算好的值；再叫探测重估：多了一条启用的绑定。
      if (result.kind === "created") {
        await refreshAhead(ctx, input.projectId);
        const fresh = await repo.bindingById(db, result.binding.id);
        if (fresh !== undefined) result.binding = fresh;
      }
      await prober.sync();
      return result;
    },
    async setAutoRelease(caller, bindingId, value, traceId) {
      const binding = await ownBinding(caller, bindingId);
      if (binding === undefined) return { kind: "not_found" };
      return setAutoRelease(ctx, caller, bindingId, value, traceId);
    },
    async setEnabled(caller, bindingId, value, traceId) {
      const binding = await ownBinding(caller, bindingId);
      if (binding === undefined) return { kind: "not_found" };
      const result = await setEnabled(ctx, caller, bindingId, value, traceId);
      // 停用、恢复都动了「有没有启用的绑定」：探测重估。
      await prober.sync();
      return result;
    },
    async removeBinding(caller, bindingId, traceId) {
      const binding = await ownBinding(caller, bindingId);
      if (binding === undefined) return { kind: "not_found" };
      const result = await removeBinding(ctx, caller, binding, traceId);
      await prober.sync();
      return result;
    },
    async preflight(caller, bindingId, mode, traceId) {
      const binding = await ownBinding(caller, bindingId);
      return binding === undefined ? undefined : evaluate(ctx, binding, mode, traceId);
    },
    startRelease: (caller, bindingId, traceId) =>
      launch(caller, bindingId, "release", "person", traceId),
    rollback: (caller, bindingId, traceId) =>
      launch(caller, bindingId, "rollback", "rollback", traceId),
    async listReleases(caller, filter) {
      if (
        filter.cursor !== undefined &&
        (await repo.releaseById(db, filter.cursor)) === undefined
      ) {
        return { kind: "bad_cursor" };
      }
      // 多读一条判「还有没有」；游标是这一页末尾那条候选行的编号，看得见看不见都算，下一页从它之后接着读。
      const candidates = await repo.listReleases(db, {
        projectId: filter.projectId,
        serverId: filter.serverId,
        status: filter.status,
        cursor: filter.cursor,
        limit: LIMITS.listPage + 1,
      });
      const page = candidates.slice(0, LIMITS.listPage);
      const last = page.at(-1);
      return {
        releases: (await filterVisible(ctx, caller, page, { serverMayBeGone: true })).map(
          toRelease,
        ),
        nextCursor: last === undefined ? "" : last.id,
        hasMore: candidates.length > LIMITS.listPage,
      };
    },
    async getRelease(caller, releaseId) {
      const release = await ownRelease(caller, releaseId);
      if (release === undefined) return undefined;
      return {
        ...toRelease(release),
        steps: release.steps.map((step) => ({
          name: step.name as ReleaseDetailShape["steps"][number]["name"],
          status: step.status as ReleaseDetailShape["steps"][number]["status"],
          startedAt: step.startedAt ?? "",
          finishedAt: step.finishedAt ?? "",
          reason: step.reason,
        })),
      };
    },
    async readLog(caller, releaseId, after) {
      if ((await ownRelease(caller, releaseId)) === undefined) return undefined;
      const rows = await repo.listLogs(db, releaseId, after, LIMITS.logPage + 1);
      const page = rows.slice(0, LIMITS.logPage);
      const last = page.at(-1);
      return {
        lines: page.map((row) => ({ seq: row.seq, at: row.at.toISOString(), text: row.text })),
        nextAfter: last === undefined ? after : last.seq,
        hasMore: rows.length > LIMITS.logPage,
      };
    },
    // 回调给的提交只用来叫醒：ahead 按此刻默认分支的最新提交重算（设计 06b「自动发布」）。
    onMerged: (projectId) =>
      runner.isStopping() ? Promise.resolve() : merged(ctx, projectId, hooks),
    async reconcileAtBoot() {
      // 原始输出的日志启动时清一遍（设计 06b「七步」的留痕一段）：每个工程留每台服务器最近 LIMITS.rawKeep 次。
      await pruneAllRaw(ctx.deps.dataDir, (projectId) =>
        repo.recentReleaseIdsPerServer(db, projectId, LIMITS.rawKeep),
      );
      return reconcileAtBoot(ctx, { isStopping: () => runner.isStopping() });
    },
    start: () => prober.sync(),
    async shutdown() {
      // 先停探测（它可能正要自动发起），再停在途的发布（在跑的命令可能正连着服务器）。
      await prober.shutdown();
      await runner.shutdown();
    },
    async whenIdle() {
      await prober.whenIdle();
      await runner.whenIdle();
    },
    state: () => {
      const probe = prober.state();
      return { ...runner.state(), probing: probe.running, scheduled: probe.scheduled };
    },
    projectDeletionCheck: (projectId) => projectDeletionCheck(ctx, projectId),
    listAllBindings: async () => (await repo.listBindings(db, {})).map(toBinding),
    // 2026-12-04 T-0097 合并去重：权威库留主干这一条 SQL 查询（数据工单 T-0089 先落地），分支的纯函数
    // authority.ts 退役；repo 那一句按 DM-20 补「时刻相同取绑定编号小」，数据工单派工与数据地图共用一把尺子。
    deployedTargetOf: (projectId) => repo.deployedTargetOf(db, projectId),
  };
}
