/**
 * 工程级的合入/废弃互斥锁（设计 04「沙盒与合入」第 1 步）：同一工程同一时刻只跑一个合入或废弃。
 * 进程内的按工程排队，不占数据库锁——锁横跨多次 git，占库锁会把事务拖过子进程。
 * 键是工程编号；等前一个跑完（成败都算）才轮到自己。平台是单进程的（2026-11-29 实现定下），
 * 多实例那天的第二道保险是落锤的 update-ref CAS（merge.ts）。
 *
 * 2026-12-03（T-0095）从 shared.ts 原样搬出：往 SessionsDeps 里加安检的回调之前，shared.ts 贴着铁律 8 的 400 行上限，
 * 设计 12 建议挪这一块（自成一体、没有别的依赖）。行为一个字不变。
 */
export interface ProjectLocks {
  run<T>(projectId: string, work: () => Promise<T>): Promise<T>;
}

export function createProjectLocks(): ProjectLocks {
  const tails = new Map<string, Promise<void>>();
  return {
    run(projectId, work) {
      const tail = tails.get(projectId) ?? Promise.resolve();
      const result = tail.then(work);
      // 新尾巴无论成败都算跑完：一个用例的失败不拖死排它后面的（它照常拿到锁）。
      tails.set(
        projectId,
        result.then(
          () => undefined,
          () => undefined,
        ),
      );
      return result;
    },
  };
}
