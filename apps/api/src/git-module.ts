import {
  createGitBackend,
  type GitBackend,
  type GitLimits,
  type ProjectsServiceDeps,
} from "@nexus/projects";
import { createRealTimers, type Timers } from "@nexus/timers";

/**
 * Git 端点的组合根接线（设计 07「文件怎么分」末段，2026-12-02 T-0074）。从 compose.ts 分出来是为了那个文件不超 400 行；
 * 这里只有装配，没有业务（主张 P4），deploy-module.ts 是先例。
 */

/** Git 端点的可替换件（规格 GA-15 到 GA-20 的验收缝）。不给就是真的；集成测试换桩。 */
export interface GitOptions {
  /** 起进程的执行器：换成起 `node -e <脚本> --` 的桩，造超时、超限、失败、中途断开，或者看数据是不是一块一块走的。 */
  backend?: GitBackend;
  /** 时长上限的那只定时器。缺省真件（unref 的 setTimeout）。 */
  timers?: Timers;
  /** 两个上限的替换：改小后按改小的数生效（规格 GA-16、GA-17、GA-19）。 */
  limits?: GitLimits;
}

/** 工程模块为 Git 端点多出来的三样依赖：测试缝优先，其次是配置项给的上限，最后是缺省的真件。 */
export function gitDeps(
  options: GitOptions | undefined,
  configured: GitLimits | undefined,
): Pick<ProjectsServiceDeps, "backend" | "timers" | "gitLimits"> {
  const limits = options?.limits ?? configured;
  return {
    backend: options?.backend ?? createGitBackend(),
    timers: options?.timers ?? createRealTimers(),
    ...(limits === undefined ? {} : { gitLimits: limits }),
  };
}
