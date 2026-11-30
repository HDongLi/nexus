import type { DatabaseHandle, Db } from "@nexus/db";
import { createFakeExecutor, type Connection, type Executor, type FakeCall } from "@nexus/servers";
import { createTestDatabase } from "./kit.ts";
import {
  clearServers,
  serverRow,
  soloServers as solo,
  type ServersStage,
  type ServersStageOptions,
} from "./servers-stage.ts";

/**
 * 钥匙与验证连接、验活两个集成文件公用的夹具（2026-11-30，T-0055：servers-reachability.integration.test.ts
 * 到了 400 行的上限，把验活那组拆到 servers-keepalive.integration.test.ts 时抽出来的）。
 * 只有 *.integration.test.ts 会 import 它。这里只放两个文件都要的准备步骤和读法，不放断言。
 *
 * 这个目录下的辅助文件不许依赖 vitest（架构闸 not-to-dev-dep：只有 .test.ts、.spec.ts 这类测试文件和
 * 各应用的 e2e 目录例外），所以开库、清表、登记用例的钩子由测试文件传进来（reachabilityKit），这里自己不 import。
 */

// ---- 探测目标（主机名照假执行器的约定：unreachable. 连不上、badkey. 认不过钥匙、nohost. 解析不出、hang. 挂起） ----

export const OK = { user: "deploy", host: "app.example", port: 22 };
export const BAD_KEY = { user: "deploy", host: "badkey.example", port: 22 };
export const DOWN = { user: "deploy", host: "unreachable.example", port: 22 };
export const NO_HOST = { user: "deploy", host: "nohost.example", port: 22 };
export const HANG = { user: "deploy", host: "hang.example", port: 22 };
/** 另一台：探在途时把档案整体换成它（审查 D-01）。假执行器对它也是通——要看的不是通不通，是记不记。 */
export const OTHER = { user: "ops", host: "other.example", port: 2222 };
/** 一轮里的第二台：和 OK 一样通，主机名不同，好按主机认出卡着的是哪一台。 */
export const SECOND = { user: "deploy", host: "second.example", port: 22 };

/** 一台验活的三样（规格 Server 的三个键）：状态、最近一次验活的时刻、上一次通的时刻。 */
export interface ReachState {
  state: string;
  checkedAt: Date | null;
  lastAt: Date | null;
}

/** 读一台的验活三样（状态、最近一次验活的时刻、上一次通的时刻）。 */
export async function reachState(db: Db, id: string): Promise<ReachState> {
  const row = await serverRow(db, id);
  return {
    state: row?.reachability ?? "(没有这一行)",
    checkedAt: row?.reachability_checked_at ?? null,
    lastAt: row?.last_reachable_at ?? null,
  };
}

/** 一条验活翻转事件该有的样子（规格 RL-60、RL-61）：来源、对象、payload 只有 serverId、请求号（定时器发的是 null）。 */
export const flip = (id: string, traceId: string | null) => ({
  source: "servers",
  subject: id,
  payload: { serverId: id },
  trace_id: traceId,
});

/** 测试文件传进来的钩子：只写了这里用得到的那部分形状，vitest 的 beforeAll、it 都合得上。 */
export interface KitHooks {
  beforeAll(fn: () => Promise<void>, timeout?: number): void;
  afterAll(fn: () => Promise<void>): void;
  beforeEach(fn: () => Promise<void>): void;
  it(name: string, fn: () => Promise<void>): void;
}

export interface ReachabilityKit {
  /** 这个测试文件自己的进程内的库。 */
  db(): Db;
  /** 读一台的验活三样。 */
  reach(id: string): Promise<ReachState>;
  /** 一条用例自己一个现场（缺省是仓里的假执行器），用完自动收，红了也收。 */
  staged(
    name: string,
    body: (stage: ServersStage) => Promise<void>,
    options?: ServersStageOptions,
  ): void;
}

/**
 * 在测试文件的顶层调一次（钩子和用例一样是在收集阶段登记的，不能在用例里调）：这个文件自己开一个
 * 进程内的库，每条用例从空表开始。
 */
export function reachabilityKit(hooks: KitHooks): ReachabilityKit {
  const { beforeAll, afterAll, beforeEach, it } = hooks;
  let database: DatabaseHandle | undefined;
  const db = (): Db => {
    if (database === undefined) throw new Error("库还没开：这个夹具在用例之外被调用了");
    return database.db;
  };
  beforeAll(async () => {
    database = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    await database?.close();
  });
  /**
   * 每条用例从空表开始。验活看的是「库里有没有配了档案的服务器」：上一条留下的服务器会让下一条的
   * 定时器约上、一轮里多探几台（留下的挂起主机还会让一轮收不了场）——2026-11-30 实弹，七条成片超时。
   */
  beforeEach(async () => {
    await clearServers(db());
  });
  return {
    db,
    reach: (id) => reachState(db(), id),
    staged(name, body, options = {}) {
      it(name, async () => {
        const { stage, close } = await solo(db(), options);
        try {
          await body(stage);
        } finally {
          await close();
        }
      });
    },
  };
}

/**
 * 扣住假执行器（「轮到它时档案刚被清掉」那条用例的闸，2026-11-30 T-0055 抽出来给「探在途时换档案」的几条共用）：
 * arm() 之后进来的命令卡住不落定，直到 release()；放行之后转给仓里的假执行器。
 * 探在途的至多 10 秒里管理员可以换档案——真等要真等，这里用一道闸把「在途」定格住。
 */
export interface ExecutorGate {
  /** 交给现场的执行器。 */
  executor: Executor;
  /** 假执行器真正收到的每一条命令（放行之后才有）。 */
  calls: FakeCall[];
  /** 卡着的命令的目标，按进来的先后。 */
  waiting: Connection[];
  /** 从现在起，进来的命令扣住不落定。 */
  arm(): void;
  /** 放行：卡着的落定，之后进来的不再扣。 */
  release(): void;
}

export function gatedExecutor(): ExecutorGate {
  const inner = createFakeExecutor();
  const waiting: Connection[] = [];
  let gate: Promise<void> | undefined;
  let open: () => void = () => undefined;
  return {
    calls: inner.calls,
    waiting,
    executor: {
      ...inner.executor,
      async run(target, command, options) {
        const held = gate;
        if (held === undefined) return inner.executor.run(target, command, options);
        waiting.push(target);
        await held;
        return inner.executor.run(target, command, options);
      },
    },
    arm() {
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
    },
    release() {
      gate = undefined;
      open();
    },
  };
}
