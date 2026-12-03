import type { FeedbackRepo, PostRow, QueuePort } from "@nexus/feedback";
import { createFeedbackRepo } from "@nexus/feedback";
import { createQueueRepo, type QueueRepo, type QueueService } from "@nexus/queue";
import { sql } from "drizzle-orm";

/**
 * 意见集成测试的几样桩（2026-12-03 T-0093）：写入后抛错的仓储、计数的事实桩、固定回一份事实的桩、计数的队列仓储。
 * 从 feedback-stage.ts 拆出来只因为铁律 8 的行数上限；那边原样再转出口。只有集成测试和量测会 import 它。
 */

// ---- 桩 ----

/**
 * 写入之后故意抛错的仓储（规格 FB-37、FB-24）：意见行、时间线、收场的处置写进去了就炸，事务回滚。
 * 只在被测的写路径上炸；点赞那两条不在内（它的回滚靠同一个事务，用例不要求）。
 */
export function repoThatThrowsAfterWrite(): {
  repo: FeedbackRepo;
  arm(): void;
  disarm(): void;
} {
  const real = createFeedbackRepo();
  const state = { armed: false };
  const after = async <T>(written: Promise<T>): Promise<T> => {
    const result = await written;
    if (state.armed) throw new Error("桩：写入之后抛错");
    return result;
  };
  return {
    repo: {
      ...real,
      insertItem: (ex, row) => after(real.insertItem(ex, row)),
      insertPost: (ex, row) => after(real.insertPost(ex, row)),
      transition: (ex, id, from, patch) => after(real.transition(ex, id, from, patch)),
      settleTask: (ex, taskId, patch) => after(real.settleTask(ex, taskId, patch)),
    },
    arm: () => void (state.armed = true),
    disarm: () => void (state.armed = false),
  };
}

/** 计数的事实桩：包着真的事实用例；boot 之后要 attach 真的服务，否则调不到。 */
export function countingFacts(): {
  taskFactsOf: QueuePort["taskFactsOf"];
  attach(service: Pick<QueueService, "taskFactsOf">): void;
  calls(): number;
} {
  let real: Pick<QueueService, "taskFactsOf"> | undefined;
  let count = 0;
  return {
    taskFactsOf: async (taskId) => {
      count += 1;
      if (real === undefined) throw new Error("事实桩还没接上真的服务");
      return real.taskFactsOf(taskId);
    },
    attach: (service) => void (real = service),
    calls: () => count,
  };
}

/** 固定回一份事实的桩（规格 FB-25：回「已取消」）。 */
export function fixedFacts(
  facts: (taskId: string) => Awaited<ReturnType<QueuePort["taskFactsOf"]>>,
): { taskFactsOf: QueuePort["taskFactsOf"]; calls(): number } {
  let count = 0;
  return {
    taskFactsOf: async (taskId) => {
      count += 1;
      return facts(taskId);
    },
    calls: () => count,
  };
}

/** 计数的队列仓储：入队用例每调一次，队列的 insert 就跑一次（「入队用例调用数是 0」靠它）。 */
export function countingQueueRepo(): { repo: QueueRepo; inserts(): number } {
  const real = createQueueRepo();
  let count = 0;
  return {
    repo: {
      ...real,
      async insert(ex, row) {
        count += 1;
        return real.insert(ex, row);
      },
    },
    inserts: () => count,
  };
}

/**
 * 第一回核对现状必输的仓储（2026-12-03 T-0093 审查 D-02 的用例）：第一次 lockInStatus 之前把这条意见改成别的状态
 * （演「分拣人的追问或驳回抢在核对现状那一句之前提交了」），真仓储那一句 UPDATE … WHERE status = 读到的 就对不上现状、回 0 行。
 * 改在同一个事务里做：进程内的库只有一条连接，另开一条去改会和这个事务互相等。
 */
export function repoWhoseFirstLockLoses(status: string): FeedbackRepo {
  const real = createFeedbackRepo();
  let lost = false;
  return {
    ...real,
    async lockInStatus(ex, id, from) {
      if (!lost) {
        lost = true;
        await ex.execute(sql`update feedback_items set status = ${status} where id = ${id}`);
      }
      return real.lockInStatus(ex, id, from);
    },
  };
}

/**
 * 写时间线必被库拒收的仓储（审查 D-04 的用例）：kind 换成检查约束不认的值，insert 抛的是真的查询错——
 * drizzle 把整句 SQL 和全部参数（带正文的那一个）拼在它的 message 上。备注、答复、留言、通知都经 insertPost。
 */
export function repoWhosePostWritesFail(): FeedbackRepo {
  const real = createFeedbackRepo();
  return {
    ...real,
    insertPost: (ex, row) => real.insertPost(ex, { ...row, kind: "not-a-kind" as PostRow["kind"] }),
  };
}
