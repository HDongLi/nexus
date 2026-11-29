import type { DatabaseHandle } from "@nexus/db";
import { authErrorCodes } from "@nexus/identity";
import { platformCaller } from "@nexus/sessions";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  anonymous,
  eventsOf,
  person,
  platformProject,
  platformSandbox,
  sandboxCount,
  sandboxRowOf,
  stagePlatformCaller,
  waitRunning,
  waitSettled,
  waitEvents,
  withoutExitCode,
  type PlatformStage,
} from "./queue.ts";
import { createTestDatabase } from "./kit.ts";
import { projectRoots } from "./projects.ts";
import { until } from "./sandboxes.ts";
import {
  countingGit,
  entryRows,
  hangingLauncher,
  rawSession,
  sessionsEvents,
  stageSessions,
  SESSIONS,
} from "./sessions.ts";

/**
 * 平台调用方的安全约束与记法（2026-11-29 第 5 片加盖；规格 Q-51、Q-17、Q-19、裁决 5；
 * 设计 05「会话模块要加的几样」第 2、3 条）：HTTP 面上造不出无账号的调用方；平台建沙盒、
 * 发消息、停会话时创建人、发送人、停止原因、事件里的 actorId、拉起的 cause 各怎么记。
 * 合入、废弃、清单与两条只读查询在 sessions-platform-reads.integration.test.ts，分文件只因为行数上限。
 *
 * 住在 testing/ 下而不是 src/ 根：T-0034 的 scope 只到 apps/api/src/testing/**。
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

describe("安全约束（规格 Q-51，编排者 2026-11-29 加）：HTTP 面上造不出无账号的调用方", () => {
  it("未登录打七条路由一律 401：带 X-Forwarded-For: 127.0.0.1、乱填 Authorization 也 401；启动器一次没调，什么都没落", async () => {
    const launchCalls: string[] = [];
    const gitCalls: string[][] = [];
    const guarded = await stageSessions(database.db, await roots.fresh(), {
      launcher: hangingLauncher(launchCalls),
      git: { git: countingGit(gitCalls) },
    });
    try {
      const projectId = randomUUID();
      const sessionId = randomUUID();
      const sandboxId = randomUUID();
      // 队列要调的六个用例各对一条路由，加上读回执（两条只读查询不挂路由，这是最近的一条）。
      const routes: Array<[string, RequestInit]> = [
        [
          SESSIONS.sandboxesOf(projectId),
          { method: "POST", body: JSON.stringify({ task: "smuggle" }) },
        ],
        [SESSIONS.sandboxesOf(projectId), { method: "GET" }],
        [
          SESSIONS.messages(projectId, sessionId),
          { method: "POST", body: JSON.stringify({ text: "x" }) },
        ],
        [SESSIONS.stop(projectId, sessionId), { method: "POST" }],
        [SESSIONS.sandboxMerge(projectId, sandboxId), { method: "POST" }],
        [SESSIONS.sandboxDiscard(projectId, sandboxId), { method: "POST", body: "{}" }],
        [SESSIONS.receipts, { method: "GET" }],
      ];
      const headers: Array<[string, Record<string, string>]> = [
        ["什么都不带", {}],
        ["回环地址", { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" }],
        ["乱填的 Bearer", { authorization: `Bearer ${randomUUID()}${randomUUID()}` }],
        ["不是 Bearer", { authorization: "Basic YWRtaW46YWRtaW4=" }],
        ["回环地址加 Bearer", { "x-forwarded-for": "127.0.0.1", authorization: "Bearer platform" }],
      ];
      const eventsBefore = (await sessionsEvents(database.db)).length;
      const gitBefore = gitCalls.length;
      for (const [label, extra] of headers) {
        for (const [path, init] of routes) {
          const res = await guarded.app.request(path, anonymous(init, extra));
          expect(res.status, `${label}：${String(init.method)} ${path}`).toBe(401);
          // 七条都是 user 级：没带会话 cookie 就是访问闸的那句话，带了什么别的请求头都一样。
          const code = ((await res.json()) as { error: { code: string } }).error.code;
          expect(code, `${label}：${path}`).toBe(authErrorCodes.required);
        }
      }
      // 交回执的入口是 public，认的是 Bearer 会话凭据（不是账号）：乱填的一律是它自己的 401（A-60）。
      // 旧系统「回环地址当管理员」的口子（B-013）就在这一类入口上，这里对着回环地址再打一遍。
      const forged = await guarded.app.request(
        SESSIONS.receipts,
        anonymous(
          { method: "POST", body: JSON.stringify({ status: "done", report: "冒充" }) },
          { "x-forwarded-for": "127.0.0.1", authorization: `Bearer ${randomUUID()}` },
        ),
      );
      expect(forged.status).toBe(401);
      expect(((await forged.json()) as { error: { code: string } }).error.code).toBe(
        "sessions_bad_credential",
      );
      // 想在请求体里塞一个调用方：访问闸在读正文之前就拦了，连 400 都轮不到。
      const smuggled = await guarded.app.request(
        SESSIONS.sandboxesOf(projectId),
        anonymous(
          {
            method: "POST",
            body: JSON.stringify({
              task: "smuggle",
              platform: true,
              behalfOf: randomUUID(),
              caller: { id: randomUUID(), isAdmin: true, groupIds: [] },
            }),
          },
          { "x-forwarded-for": "127.0.0.1" },
        ),
      );
      expect(smuggled.status).toBe(401);
      // 什么都没发生：进程没起、git 没跑、事件没发、沙盒没建（这条排在文件最前，库里还没有沙盒）。
      expect(launchCalls).toEqual([]);
      expect(gitCalls.length).toBe(gitBefore);
      expect(await sessionsEvents(database.db)).toHaveLength(eventsBefore);
      expect(await sandboxCount(database.db)).toBe(0);
    } finally {
      await guarded.sessions.service.shutdown();
    }
  }, 30_000);
});

describe("平台调用方建沙盒（规格 Q-19、裁决 5）", () => {
  it("平台自己建：不判可见性；沙盒行与沙盒会话行的创建人是空；三个事件都不带 actorId；拉起的 cause 是 queue", async () => {
    const p = await platformProject(stage, "plat-plain");
    // 对照：同一个人以账号的身份调，在「谁都看不见」的应用上回 undefined——平台能成，才说明它跳过了可见性。
    expect(
      await stage.blind.sessions.service.listSandboxes(person(p.userId), p.projectId),
    ).toBeUndefined();

    const row = await platformSandbox(stage, p, "task-plain");
    expect(row.createdById).toBeNull();
    expect(row.mergedById).toBeNull();
    expect(await sandboxRowOf(stage.db, row.id)).toEqual({
      id: row.id,
      session_id: row.sessionId,
      created_by_id: null,
      merged_by_id: null,
      merge_commit: null,
      merged_at: null,
      discarded_at: null,
    });
    expect(await rawSession(stage.db, row.sessionId)).toMatchObject({
      kind: "sandbox",
      name: "task-plain",
      created_by_id: null,
    });

    const [sandboxCreated] = await eventsOf(stage.db, "sessions.sandbox.created", row.id);
    expect(Object.keys(sandboxCreated?.payload ?? {}).sort()).toEqual([
      "baseCommit",
      "branch",
      "projectId",
      "sandboxId",
      "task",
    ]);
    expect(sandboxCreated?.trace_id).toBeNull();
    const [sessionCreated] = await eventsOf(stage.db, "sessions.session.created", row.sessionId);
    expect(Object.keys(sessionCreated?.payload ?? {}).sort()).toEqual([
      "kind",
      "name",
      "projectId",
      "sessionId",
    ]);

    // 就绪是先置 running 再发 started：断言 started 之前等 started 本身，不拿状态赌先后。
    await waitEvents(stage.db, "sessions.session.started", row.sessionId, 1);
    const [started] = await eventsOf(stage.db, "sessions.session.started", row.sessionId);
    expect(started?.payload).toEqual({
      sessionId: row.sessionId,
      projectId: p.projectId,
      kind: "sandbox",
      cause: "queue",
    });
    expect(started?.trace_id).toBeNull();
  }, 30_000);

  it("平台替人建（behalfOf）：创建人仍是空，三个事件的操作者都是那个人，cause 还是 queue", async () => {
    const p = await platformProject(stage, "plat-behalf");
    const row = await platformSandbox(stage, p, "task-behalf", platformCaller(p.userId));
    expect(row.createdById).toBeNull();
    expect((await sandboxRowOf(stage.db, row.id))?.created_by_id).toBeNull();
    expect((await rawSession(stage.db, row.sessionId))?.created_by_id).toBeNull();
    expect(
      (await eventsOf(stage.db, "sessions.sandbox.created", row.id))[0]?.payload,
    ).toMatchObject({ actorId: p.userId });
    expect(
      (await eventsOf(stage.db, "sessions.session.created", row.sessionId))[0]?.payload,
    ).toMatchObject({ actorId: p.userId });
    await waitEvents(stage.db, "sessions.session.started", row.sessionId, 1);
    expect(
      (await eventsOf(stage.db, "sessions.session.started", row.sessionId))[0]?.payload,
    ).toEqual({
      sessionId: row.sessionId,
      projectId: p.projectId,
      kind: "sandbox",
      actorId: p.userId,
      cause: "queue",
    });
  }, 30_000);
});

describe("平台调用方发消息与停会话（规格 Q-17、设计 05「记法」第 3 条）", () => {
  it("发消息：senderId 是替的人，没有就是空；message.sent 的 actorId 跟着它，没有就缺键；自动拉起的 cause 是 queue", async () => {
    const p = await platformProject(stage, "plat-message");
    const row = await platformSandbox(stage, p, "task-message");
    await waitRunning(stage.db, row.sessionId);
    const service = stage.blind.sessions.service;
    const entries = async () => await entryRows(stage.db, row.sessionId);
    const userEntries = async () =>
      (await entries())
        .filter((entry) => entry.kind === "user")
        .map((entry) => [entry.seq, entry.sender_id]);
    const agentEntryCount = async () =>
      (await entries()).filter((entry) => entry.kind === "assistant").length;

    // 停掉再发：走「不在跑的先拉起来」那条路（A-23），才看得到发消息带起的 cause。
    await service.stopSession(platformCaller(), p.projectId, row.sessionId, undefined);
    await waitSettled(stage.db, row.sessionId, "platform");
    const forPerson = await service.sendMessage(
      platformCaller(p.userId),
      p.projectId,
      row.sessionId,
      { text: "平台的说明\n\n替人入队的任务说明" },
      undefined,
    );
    expect(forPerson.kind).toBe("ok");
    // 等第一句的回声落到轨迹再往下：序号在会话内连续，回声占 2，下一句用户消息才是 3。
    // 只等到 running 就停会话，满载下停止会抢在回声前面（全套并跑实弹：第二句拿到 2）——审查 D-02 说的
    // 时敏缝隙族，等条件、不迁就期望值。回声在就绪之后才有，所以这一步也保证了 started 已经发出。
    await until(stage.db, "第一句的回声落到轨迹", async () => (await agentEntryCount()) >= 1);
    expect(await userEntries()).toEqual([[1, p.userId]]);
    expect((await eventsOf(stage.db, "sessions.message.sent", row.sessionId))[0]?.payload).toEqual({
      sessionId: row.sessionId,
      seq: 1,
      actorId: p.userId,
      attachmentCount: 0,
      redacted: false,
    });

    // 平台自己发：发送人是空，事件不带 actorId。
    await service.stopSession(platformCaller(), p.projectId, row.sessionId, undefined);
    await waitSettled(stage.db, row.sessionId, "platform");
    const own = await service.sendMessage(
      platformCaller(),
      p.projectId,
      row.sessionId,
      { text: "继续" },
      undefined,
    );
    expect(own.kind).toBe("ok");
    // 第三次拉起的 started 落了事件再数（下面对三条 started 逐条断言）。
    await waitEvents(stage.db, "sessions.session.started", row.sessionId, 3);
    // 序号在会话内连续：第一句的回声占了 2，第二句用户消息是 3（上面已经等到了回声）。
    expect(await userEntries()).toEqual([
      [1, p.userId],
      [3, null],
    ]);
    const sent = await eventsOf(stage.db, "sessions.message.sent", row.sessionId);
    expect(sent.map((event) => event.payload)).toEqual([
      {
        sessionId: row.sessionId,
        seq: 1,
        actorId: p.userId,
        attachmentCount: 0,
        redacted: false,
      },
      { sessionId: row.sessionId, seq: 3, attachmentCount: 0, redacted: false },
    ]);
    expect(sent.every((event) => event.trace_id === null)).toBe(true);
    // 三次拉起：建沙盒带起的（平台自己）、替人发消息带起的、平台自己发消息带起的——动因都是 queue。
    const started = await eventsOf(stage.db, "sessions.session.started", row.sessionId);
    expect(started.map((event) => [event.payload.cause, event.payload.actorId])).toEqual([
      ["queue", undefined],
      ["queue", p.userId],
      ["queue", undefined],
    ]);
  }, 60_000);

  it("停会话：平台替人停的按人记（原因 person、stopped 事件带那个人）；平台自己收的按平台记（事件不带 actorId）", async () => {
    const p = await platformProject(stage, "plat-stop");
    const row = await platformSandbox(stage, p, "task-stop");
    await waitRunning(stage.db, row.sessionId);
    const service = stage.blind.sessions.service;

    const forPerson = await service.stopSession(
      platformCaller(p.userId),
      p.projectId,
      row.sessionId,
      undefined,
    );
    // 停止先落库再等进程：回应里的会话就已经是 stopped、原因是 person（A-01 的表）。
    expect(forPerson.kind === "ok" && forPerson.session.lastExitReason).toBe("person");
    await waitSettled(stage.db, row.sessionId, "person");
    // 收尾是先删凭据再发 stopped：凭据删光不等于事件已发，等事件。
    await waitEvents(stage.db, "sessions.session.stopped", row.sessionId, 1);
    const stopped = await eventsOf(stage.db, "sessions.session.stopped", row.sessionId);
    expect(stopped.map((event) => withoutExitCode(event.payload))).toEqual([
      { sessionId: row.sessionId, projectId: p.projectId, reason: "person", actorId: p.userId },
    ]);

    // 再拉起来，平台自己收。
    await service.sendMessage(
      platformCaller(),
      p.projectId,
      row.sessionId,
      { text: "再拉起" },
      undefined,
    );
    await waitRunning(stage.db, row.sessionId);
    const own = await service.stopSession(platformCaller(), p.projectId, row.sessionId, undefined);
    expect(own.kind === "ok" && own.session.lastExitReason).toBe("platform");
    await waitSettled(stage.db, row.sessionId, "platform");
    await waitEvents(stage.db, "sessions.session.stopped", row.sessionId, 2);
    const all = await eventsOf(stage.db, "sessions.session.stopped", row.sessionId);
    expect(all).toHaveLength(2);
    expect(withoutExitCode(all[1]?.payload ?? {})).toEqual({
      sessionId: row.sessionId,
      projectId: p.projectId,
      reason: "platform",
    });
  }, 60_000);
});
