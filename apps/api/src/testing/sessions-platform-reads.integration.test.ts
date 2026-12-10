import type { DatabaseHandle } from "@nexus/db";
import { createGitRunner } from "@nexus/projects";
import { platformCaller } from "@nexus/sessions";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  credentialOf,
  eventsOf,
  person,
  platformProject,
  platformSandbox,
  postReceipt,
  sandboxRowOf,
  stagePlatformCaller,
  waitRunning,
  waitSettled,
  waitEvents,
  withoutExitCode,
  type PlatformStage,
} from "./queue.ts";
import {
  bareMain,
  commitIn,
  createSandbox,
  mergeSandbox,
  sandboxDirOf,
  sandboxOf,
  until,
} from "./sandboxes.ts";
import { createTestDatabase } from "./kit.ts";
import { projectRoots } from "./projects.ts";
import { SESSIONS, rawSession } from "./sessions.ts";

/**
 * 平台调用方的合入、废弃、清单与两条只读查询（2026-11-29 第 5 片加盖；规格 Q-24、Q-51；
 * 设计 05「会话模块要加的几样」第 2、3、6、7 条）。安全约束与建、发、停在
 * sessions-platform-caller.integration.test.ts，分文件只因为行数上限。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: PlatformStage;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  stage = await stagePlatformCaller(database.db, await roots.fresh());
}, 30_000);

afterAll(async () => {
  await stage.shutdown();
  await roots.removeAll();
  await database.close();
});

describe("平台调用方合入与废弃（规格 Q-24；设计 05 第 7 条）", () => {
  it("平台合的：mergedById 是空、事件不带 actorId、会话停成 platform；人合的把人记进 mergedById、事件带 actorId", async () => {
    const p = await platformProject(stage, "plat-merge");
    const mine = await platformSandbox(stage, p, "task-merge");
    await waitRunning(stage.db, mine.sessionId);
    await commitIn(sandboxDirOf(stage.h, p.projectId, "task-merge"), "平台合入前的一笔");
    const merged = await stage.blind.sessions.service.mergeSandbox(
      platformCaller(),
      p.projectId,
      mine.id,
      undefined,
    );
    expect(merged.kind).toBe("ok");
    const stored = await sandboxRowOf(stage.db, mine.id);
    expect(stored?.merged_by_id).toBeNull();
    expect(stored?.merge_commit).not.toBeNull();
    expect((await rawSession(stage.db, mine.sessionId))?.last_exit_reason).toBe("platform");
    const [event] = await eventsOf(stage.db, "sessions.sandbox.merged", mine.id);
    expect(Object.keys(event?.payload ?? {}).sort()).toEqual([
      "commits",
      "mergeCommit",
      "projectId",
      "sandboxId",
      "task",
    ]);
    expect(event?.trace_id).toBeNull();
    // 收回时停会话：stopped 在凭据删行之后才发，等事件本身。
    await waitEvents(stage.db, "sessions.session.stopped", mine.sessionId, 1);
    const stopped = await eventsOf(stage.db, "sessions.session.stopped", mine.sessionId);
    expect(withoutExitCode(stopped.at(-1)?.payload ?? {})).toEqual({
      sessionId: mine.sessionId,
      projectId: p.projectId,
      reason: "platform",
    });

    // 对照：人走路由合入，mergedById 是本人，merged 事件带 actorId，stopped 事件也带。
    const theirs = sandboxOf(await createSandbox(stage.hs, p, "task-merge-human"));
    await waitRunning(stage.db, theirs.sessionId);
    await commitIn(sandboxDirOf(stage.hs, p.projectId, "task-merge-human"), "人合入前的一笔");
    expect((await mergeSandbox(stage.hs, p, theirs.id)).status).toBe(200);
    await waitEvents(stage.db, "sessions.session.stopped", theirs.sessionId, 1);
    expect((await sandboxRowOf(stage.db, theirs.id))?.merged_by_id).toBe(p.userId);
    expect(
      (await eventsOf(stage.db, "sessions.sandbox.merged", theirs.id))[0]?.payload,
    ).toMatchObject({ actorId: p.userId });
    expect(
      (await eventsOf(stage.db, "sessions.session.stopped", theirs.sessionId)).at(-1)?.payload,
    ).toMatchObject({ reason: "platform", actorId: p.userId });
    // 清单接口的 Sandbox 还是十五键：mergedById 不进接口。
    const list = await stage.seen.app.request(SESSIONS.sandboxesOf(p.projectId), {
      headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
    });
    const body = (await list.json()) as { sandboxes: Array<Record<string, unknown>> };
    const view = body.sandboxes.find((sandbox) => sandbox.id === theirs.id);
    expect(view && Object.keys(view).sort()).toEqual([
      "ahead",
      "baseCommit",
      "behind",
      "branch",
      "createdAt",
      "createdById",
      "dirty",
      "id",
      "lastConflictAt",
      "mergeCommit",
      "mergedAt",
      "projectId",
      "sessionId",
      "sourceSessionId",
      "state",
      "task",
    ]);
  }, 60_000);

  it("平台废弃的：停会话原因 platform、事件不带 actorId；强制闸照旧（有未合入提交、不带 force 回 unmerged）", async () => {
    const p = await platformProject(stage, "plat-discard");
    const service = stage.blind.sessions.service;
    const guarded = await platformSandbox(stage, p, "task-discard-1");
    await waitRunning(stage.db, guarded.sessionId);
    await commitIn(sandboxDirOf(stage.h, p.projectId, "task-discard-1"), "一笔没合入的");
    expect(
      await service.discardSandbox(
        platformCaller(),
        p.projectId,
        guarded.id,
        { force: false },
        undefined,
      ),
    ).toEqual({ kind: "unmerged", commits: 1, dirty: false });

    const row = await platformSandbox(stage, p, "task-discard-2");
    await waitRunning(stage.db, row.sessionId);
    expect(
      (
        await service.discardSandbox(
          platformCaller(),
          p.projectId,
          row.id,
          { force: false },
          undefined,
        )
      ).kind,
    ).toBe("ok");
    await waitSettled(stage.db, row.sessionId, "platform");
    await waitEvents(stage.db, "sessions.session.stopped", row.sessionId, 1);
    expect((await sandboxRowOf(stage.db, row.id))?.discarded_at).not.toBeNull();
    const [event] = await eventsOf(stage.db, "sessions.sandbox.discarded", row.id);
    expect(event?.payload).toEqual({
      sandboxId: row.id,
      projectId: p.projectId,
      task: "task-discard-2",
      unmergedCommits: 0,
      forced: false,
    });
    expect(event?.trace_id).toBeNull();
    const stopped = await eventsOf(stage.db, "sessions.session.stopped", row.sessionId);
    expect(withoutExitCode(stopped.at(-1)?.payload ?? {})).toEqual({
      sessionId: row.sessionId,
      projectId: p.projectId,
      reason: "platform",
    });
    // 废弃成了，它的会话连带收起（2026-12-01 T-0065，A-57 勘误、A-77）：平台自己废弃的没有操作者，
    // 收起事件里就不带 actorId 这个键（同上面废弃事件的记法）；恰好一条。
    const archived = await eventsOf(stage.db, "sessions.session.archived", row.sessionId);
    expect(archived.map((event) => event.payload)).toEqual([
      { sessionId: row.sessionId, projectId: p.projectId, kind: "sandbox", name: "task-discard-2" },
    ]);
    expect((await rawSession(stage.db, row.sessionId))?.archived_at).not.toBeNull();
  }, 60_000);
});

describe("平台调用方的清单与两条只读查询（规格 Q-51；设计 05 第 6 条）", () => {
  it("listSandboxes：平台拿得到（不判可见性），状态照常现算；同一个人以账号身份调是 undefined", async () => {
    const p = await platformProject(stage, "plat-list");
    await platformSandbox(stage, p, "task-list-1");
    await platformSandbox(stage, p, "task-list-2");
    await commitIn(sandboxDirOf(stage.h, p.projectId, "task-list-2"), "领先一笔");
    const views = await stage.blind.sessions.service.listSandboxes(platformCaller(), p.projectId);
    // 测试的时钟不走，两个沙盒的 createdAt 相同，次序落到随机编号上：不依赖次序，按任务名认。
    expect(views).toHaveLength(2);
    expect(
      views?.map((view) => ({ task: view.row.task, ahead: view.ahead, state: view.state })),
    ).toEqual(
      expect.arrayContaining([
        { task: "task-list-1", ahead: 0, state: "idle" },
        { task: "task-list-2", ahead: 1, state: "ready" },
      ]),
    );
    expect(
      await stage.blind.sessions.service.listSandboxes(person(p.userId), p.projectId),
    ).toBeUndefined();
  }, 30_000);

  it("sandboxSnapshot 与 sessionReceipts：形状在真库上钉一遍；只读库，git 一次没跑", async () => {
    const service = stage.blind.sessions.service;
    expect(await service.sandboxSnapshot(randomUUID())).toBeUndefined();
    const p = await platformProject(stage, "plat-snapshot");
    const row = await platformSandbox(stage, p, "task-snapshot", platformCaller(p.userId));
    const other = await platformSandbox(stage, p, "task-snapshot-other");
    await waitRunning(stage.db, row.sessionId);
    await waitRunning(stage.db, other.sessionId);

    // 只读库：这一段里 git 的调用数是 0（换成会数的桩，量完换回真 git）。
    const real = createGitRunner();
    let gitCalls = 0;
    stage.mutable.set({
      run: async (args, cwd) => {
        gitCalls += 1;
        return real.run(args, cwd);
      },
    });
    try {
      const fresh = await service.sandboxSnapshot(row.id);
      expect(Object.keys(fresh ?? {})).toEqual(["sandbox", "session", "lastReceiptSeq"]);
      expect(fresh?.sandbox.id).toBe(row.id);
      expect(fresh?.sandbox.mergedById).toBeNull();
      expect(fresh?.session).toEqual({
        status: "running",
        working: false,
        lastSeq: 0,
        lastExitReason: null,
        lastHumanEntry: null,
        lastAgentEntrySeq: 0,
      });
      expect(fresh?.lastReceiptSeq).toBe(0);

      // 平台替人发一句，假助手回声：人话一条、代理条目一条。
      const sent = await service.sendMessage(
        platformCaller(p.userId),
        p.projectId,
        row.sessionId,
        { text: "你好" },
        undefined,
      );
      expect(sent.kind).toBe("ok");
      await until(stage.db, "回声落到轨迹", async () => {
        return ((await service.sandboxSnapshot(row.id))?.session?.lastAgentEntrySeq ?? 0) >= 2;
      });
      const echoed = await service.sandboxSnapshot(row.id);
      expect(echoed?.session).toMatchObject({
        status: "running",
        working: false,
        lastSeq: 2,
        lastExitReason: null,
        lastHumanEntry: { seq: 1, senderId: p.userId },
        lastAgentEntrySeq: 2,
      });
      expect(echoed?.session?.lastHumanEntry?.at).toBeInstanceOf(Date);

      // 回执：这个会话一份、别的会话一份（用抄来的凭据直接交）。
      const mine = await postReceipt(stage.blind, credentialOf(stage.captured, row.sessionId), {
        status: "done",
        report: "做完",
      });
      expect(mine.status).toBe(201);
      const theirs = await postReceipt(stage.blind, credentialOf(stage.captured, other.sessionId), {
        status: "failed",
        report: "别的会话",
      });
      expect(theirs.status).toBe(201);
      expect((await service.sandboxSnapshot(row.id))?.lastReceiptSeq).toBe(mine.receipt.seq);
      expect((await service.sandboxSnapshot(other.id))?.lastReceiptSeq).toBe(theirs.receipt.seq);
      expect((await service.sessionReceipts(row.sessionId, 0, 50)).map((item) => item.seq)).toEqual(
        [mine.receipt.seq],
      );
      expect(await service.sessionReceipts(row.sessionId, mine.receipt.seq, 50)).toEqual([]);
      expect((await service.sessionReceipts(row.sessionId, 0, 1)).map((item) => item.seq)).toEqual([
        mine.receipt.seq,
      ]);
      expect(gitCalls, "快照与回执的读不该跑 git").toBe(0);
    } finally {
      stage.mutable.set(real);
    }
    // 默认分支没有被这一段动过。
    expect(await bareMain(stage.h, p.projectId)).toBe(row.baseCommit);
  }, 60_000);
});
