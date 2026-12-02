import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deleteBlockedMessage } from "./codes.ts";
import { PROJECT_DELETED } from "./events.ts";
import { blockersOf } from "./remove.ts";
import { eraseRepository } from "./repository.ts";
import { createFakeRepo, projectRow, T0 } from "./testing/fake.ts";
import {
  ALICE_CALLER,
  BOB,
  CHIEF,
  NOTHING_BLOCKING,
  setup,
  type Harness,
} from "./testing/setup.ts";
import type { DeleteCounts, ProjectDeletionChecks, Visibility } from "./shared.ts";

/**
 * 删除的用例（规格 P-39 到 P-44）：五个数到 reasons 的翻法、谁能删、什么时候不删、
 * 事务里删记录记事件、提交之后才动磁盘、库拒绝时翻成 409。不碰数据库；真库上的级联和约束在 apps/api 的集成测试里验。
 */

const SECOND = 1000;
const FIRST = "30000000-0000-4000-8000-000000000001";
const BOBS = "30000000-0000-4000-8000-000000000003";
const seed = () => [
  projectRow({ id: FIRST, slug: "first" }),
  projectRow({ id: BOBS, slug: "bobs", createdById: BOB.id }),
];
const ZERO: DeleteCounts = {
  runningSessions: 0,
  activeSandboxes: 0,
  openTasks: 0,
  enabledBindings: 0,
  runningReleases: 0,
};
/** 三句查询的桩：记下问的是哪一句、哪个工程，回的全是零；answer 在回之前先调（挂住、抛错都靠它）。 */
function asking(answer?: () => void): { checks: ProjectDeletionChecks; asked: string[] } {
  const asked: string[] = [];
  const zero = {
    sessions: { runningSessions: 0, activeSandboxes: 0 },
    bindings: { enabledBindings: 0, runningReleases: 0 },
    tasks: { openTasks: 0 },
  };
  const ask = (name: keyof ProjectDeletionChecks) => async (projectId: string) => {
    asked.push(`${name}:${projectId}`);
    await answer?.();
    return zero[name];
  };
  return {
    asked,
    checks: {
      sessions: ask("sessions") as ProjectDeletionChecks["sessions"],
      bindings: ask("bindings") as ProjectDeletionChecks["bindings"],
      tasks: ask("tasks") as ProjectDeletionChecks["tasks"],
    },
  };
}
/** 恒真的范围：全都在（规格 P-10 的「接恒真的判定」）。 */
const everyoneScope: Visibility = () => ({ kind: "all" });
const opened: Harness[] = [];

afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.removeAll();
});

const open = async (options: Parameters<typeof setup>[0] = {}): Promise<Harness> => {
  const harness = await setup(options);
  opened.push(harness);
  return harness;
};

/** 一个像样的裸仓库目录：删之前在、删之后不在，才算真的动了磁盘。 */
async function withRepository(harness: Harness, id: string): Promise<void> {
  await mkdir(join(harness.root, `${id}.git`), { recursive: true });
  await writeFile(join(harness.root, `${id}.git`, "HEAD"), "ref: refs/heads/main\n", "utf8");
}

describe("五个数到 reasons 的翻法（规格 P-41）", () => {
  it("全零是空数组；单个大于零翻成自己的码", () => {
    expect(blockersOf(ZERO)).toEqual([]);
    const cases: Array<[Partial<DeleteCounts>, string]> = [
      [{ runningSessions: 1 }, "session_running"],
      [{ activeSandboxes: 2 }, "sandbox_active"],
      [{ openTasks: 1 }, "task_open"],
      [{ enabledBindings: 3 }, "binding_enabled"],
      [{ runningReleases: 1 }, "release_in_flight"],
    ];
    for (const [counts, reason] of cases) {
      expect(blockersOf({ ...ZERO, ...counts }), JSON.stringify(counts)).toEqual([reason]);
    }
  });

  it("次序固定、不重复：给数的次序打乱，出来的次序照表；五个都有就是五个", () => {
    expect(
      blockersOf({ ...ZERO, runningReleases: 2, activeSandboxes: 1, runningSessions: 1 }),
    ).toEqual(["session_running", "sandbox_active", "release_in_flight"]);
    expect(
      blockersOf({
        runningSessions: 9,
        activeSandboxes: 9,
        openTasks: 9,
        enabledBindings: 9,
        runningReleases: 9,
      }),
    ).toEqual([
      "session_running",
      "sandbox_active",
      "task_open",
      "binding_enabled",
      "release_in_flight",
    ]);
  });

  it("那句人话把列出的每一种都说到，并说先处理这些再删", () => {
    expect(deleteBlockedMessage(["session_running"])).toBe(
      "这个工程现在删不了：有会话的助手还在运行。先处理这些再删。",
    );
    expect(deleteBlockedMessage(["sandbox_active", "binding_enabled"])).toBe(
      "这个工程现在删不了：有沙盒还没合入或废弃；有启用中的发布绑定。先处理这些再删。",
    );
    expect(
      deleteBlockedMessage([
        "session_running",
        "sandbox_active",
        "task_open",
        "binding_enabled",
        "release_in_flight",
      ]),
    ).toBe(
      "这个工程现在删不了：有会话的助手还在运行；有沙盒还没合入或废弃；有队列任务还没收场；有启用中的发布绑定；有一次发布还没结束。先处理这些再删。",
    );
  });
});

describe("谁能删、什么时候不删（规格 P-39、P-40）", () => {
  it("看不见和不存在回得一样：not_found；不问三句查询、不动库、不发事件、不碰磁盘", async () => {
    const { checks, asked } = asking();
    const harness = await open({ seed: seed(), deletionChecks: checks });
    const invisible = await harness.service.remove(ALICE_CALLER, BOBS, "trace-1");
    const missing = await harness.service.remove(
      ALICE_CALLER,
      "30000000-0000-4000-8000-000000000009",
      "trace-1",
    );
    expect(invisible).toEqual({ kind: "not_found" });
    expect(invisible).toEqual(missing);
    expect(asked).toEqual([]);
    expect(harness.repo.state.deleted).toEqual([]);
    expect(harness.eventLog.emitted).toEqual([]);
    expect(harness.erase.calls).toEqual([]);
  });

  it("看得见但不是创建者也不是管理员：forbidden；管理员删别人的能走到检查", async () => {
    const harness = await open({ seed: seed(), canSee: everyoneScope });
    expect(await harness.service.remove(BOB, FIRST, "trace-1")).toEqual({ kind: "forbidden" });
    expect(harness.repo.state.deleted).toEqual([]);
    expect(harness.erase.calls).toEqual([]);
    // 管理员删乙的：没人挡，删得掉，事件里的操作者是管理员
    const result = await harness.service.remove(CHIEF, BOBS, "trace-2");
    expect(result).toEqual({ kind: "ok" });
    expect(harness.eventLog.emitted[0]?.payload).toEqual({
      projectId: BOBS,
      slug: "bobs",
      actorId: CHIEF.id,
    });
  });

  it("有挡着的：blocked 带全部原因、次序照表；三句都问了；库、事件、磁盘都没动", async () => {
    const harness = await open({
      seed: seed(),
      deletionChecks: {
        ...NOTHING_BLOCKING,
        sessions: async () => ({ runningSessions: 1, activeSandboxes: 0 }),
        bindings: async () => ({ enabledBindings: 2, runningReleases: 0 }),
      },
    });
    harness.repo.state.groups.push({ projectId: FIRST, groupId: "g-1" });
    expect(await harness.service.remove(ALICE_CALLER, FIRST, "trace-1")).toEqual({
      kind: "blocked",
      reasons: ["session_running", "binding_enabled"],
    });
    expect(harness.repo.state.projects.map((project) => project.id).sort()).toEqual(
      [BOBS, FIRST].sort(),
    );
    expect(harness.repo.state.groups).toEqual([{ projectId: FIRST, groupId: "g-1" }]);
    expect(harness.eventLog.emitted).toEqual([]);
    expect(harness.erase.calls).toEqual([]);
    expect(harness.log.entries()).toEqual([]);
  });

  it("三句查询并行问：三句都发出去了才有第一句回来", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { checks, asked } = asking(() => void gate);
    const harness = await open({ seed: seed(), deletionChecks: checks });
    const pending = harness.service.remove(ALICE_CALLER, FIRST, "trace-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(asked).toEqual([`sessions:${FIRST}`, `bindings:${FIRST}`, `tasks:${FIRST}`]);
    release();
    expect(await pending).toEqual({ kind: "ok" });
  });

  it("任何一句查询抛错就往上抛：问不出来不能说「不挡」；什么都不删、不发、不碰磁盘", async () => {
    const harness = await open({
      seed: seed(),
      deletionChecks: {
        ...NOTHING_BLOCKING,
        bindings: async () => {
          throw new Error("库连不上");
        },
      },
    });
    await expect(harness.service.remove(ALICE_CALLER, FIRST, "trace-1")).rejects.toThrow(
      "库连不上",
    );
    expect(harness.repo.state.deleted).toEqual([]);
    expect(harness.eventLog.emitted).toEqual([]);
    expect(harness.erase.calls).toEqual([]);
  });
});

describe("删的次序（规格 P-42、P-43、P-44）", () => {
  it("删成：同一个事务里先删记录、关系跟着没、再发事件；提交之后才动磁盘，时间戳取自时钟", async () => {
    const harness = await open({ seed: seed() });
    await withRepository(harness, FIRST);
    harness.repo.state.groups.push({ projectId: FIRST, groupId: "g-1" });
    harness.clock.tick(SECOND);
    const order: string[] = [];
    const eraseRepo = harness.repo.delete.bind(harness.repo);
    harness.repo.delete = async (ex, id) => {
      const deleted = await eraseRepo(ex, id);
      order.push("delete");
      return deleted;
    };
    const emit = harness.eventLog.emit.bind(harness.eventLog);
    harness.eventLog.emit = async (input, tx) => {
      order.push("event");
      return emit(input, tx);
    };
    const run = harness.erase.run.bind(harness.erase);
    harness.erase.run = async (input) => {
      order.push("erase");
      return run(input);
    };

    expect(await harness.service.remove(ALICE_CALLER, FIRST, "trace-del")).toEqual({ kind: "ok" });

    expect(order).toEqual(["delete", "event", "erase"]);
    expect(harness.repo.state.projects.map((project) => project.id)).toEqual([BOBS]);
    expect(harness.repo.state.groups).toEqual([]);
    // 事件：和「建成」同样三个键，subject 是工程编号，traceId 是请求号，写在同一个事务里
    expect(harness.eventLog.emitted).toEqual([
      {
        type: PROJECT_DELETED,
        source: "projects",
        subject: FIRST,
        payload: { projectId: FIRST, slug: "first", actorId: ALICE_CALLER.id },
        occurredAt: new Date(T0.getTime() + SECOND).toISOString(),
        traceId: "trace-del",
      },
    ]);
    expect(harness.eventLog.executors).toEqual([harness.tx]);
    // 磁盘：提交之后才动，目录名带着时钟的毫秒；动完目录不在了
    expect(harness.erase.calls).toEqual([
      { root: harness.root, id: FIRST, timestamp: T0.getTime() + SECOND },
    ]);
    expect(await readdir(harness.root)).toEqual([]);
    // 顺利时一条日志都不记
    expect(harness.log.entries()).toEqual([]);
  });

  it("查完到删完之间被别人删了（删 0 行）：not_found；不发事件、不碰磁盘", async () => {
    const harness = await open({ seed: seed() });
    expect(await harness.service.remove(ALICE_CALLER, FIRST)).toEqual({ kind: "ok" });
    expect(await harness.service.remove(ALICE_CALLER, FIRST)).toEqual({ kind: "not_found" });
    expect(harness.eventLog.emitted).toHaveLength(1);
    expect(harness.erase.calls).toHaveLength(1);
  });

  it("库拒绝引用约束（23001 或 23503）：翻成 blocked、reasons 恰是 release_in_flight；不发事件、不碰磁盘", async () => {
    // 进程内的库（新版 Postgres）报 23001，老版本报 23503，两种都认；每种各用一个现场（内存替身不回滚）
    for (const code of ["23001", "23503"]) {
      const harness = await open({ seed: seed() });
      harness.repo.failAfterDelete = new Error('Failed query: delete from "projects"', {
        cause: Object.assign(
          new Error(
            'update or delete on table "projects" violates foreign key constraint "deploy_releases_occupied_binding_id_deploy_bindings_id_fk" on table "deploy_releases"',
          ),
          { code },
        ),
      });
      expect(await harness.service.remove(ALICE_CALLER, FIRST, "trace-1"), code).toEqual({
        kind: "blocked",
        reasons: ["release_in_flight"],
      });
      expect(harness.eventLog.emitted).toEqual([]);
      expect(harness.erase.calls).toEqual([]);
    }
  });

  it("别的原因往上抛：不说成 409，也不碰磁盘", async () => {
    const harness = await open({ seed: seed() });
    harness.repo.failAfterDelete = new Error("写入之后磁盘满了");
    await expect(harness.service.remove(ALICE_CALLER, FIRST)).rejects.toThrow("磁盘满了");
    expect(harness.eventLog.emitted).toEqual([]);
    expect(harness.erase.calls).toEqual([]);
  });

  it("磁盘那一步失败：只记一条带工程编号、请求号、败在哪一步的错误日志；结果照旧 ok，事件照发", async () => {
    for (const step of ["rename", "remove"] as const) {
      const harness = await open({ seed: seed(), repo: createFakeRepo(seed()) });
      await withRepository(harness, FIRST);
      harness.erase.fail = step;
      expect(await harness.service.remove(ALICE_CALLER, FIRST, `trace-${step}`)).toEqual({
        kind: "ok",
      });
      expect(harness.eventLog.emitted.map((event) => event.type)).toEqual([PROJECT_DELETED]);
      expect(harness.log.entries()).toEqual([
        {
          level: "error",
          info: {
            requestId: `trace-${step}`,
            projectId: FIRST,
            step,
            err: expect.any(Error),
          },
          message: expect.stringContaining("删不掉"),
        },
      ]);
    }
  });
});

describe("真实现对临时目录（规格 P-43）", () => {
  it("先改名再删：删完原名不在，也没有 .deleted- 的目录；目录本来就不在不算错", async () => {
    const harness = await open({ seed: seed() });
    await withRepository(harness, FIRST);
    expect(
      await eraseRepository.run({ root: harness.root, id: FIRST, timestamp: 1_797_000_000_000 }),
    ).toEqual({
      ok: true,
      existed: true,
    });
    expect(await readdir(harness.root)).toEqual([]);
    expect(
      await eraseRepository.run({ root: harness.root, id: FIRST, timestamp: 1_797_000_000_001 }),
    ).toEqual({ ok: true, existed: false });
    expect(await readdir(harness.root)).toEqual([]);
  });
});
