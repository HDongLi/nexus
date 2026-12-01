import type { DatabaseHandle } from "@nexus/db";
import type { SessionsRepo } from "@nexus/sessions";
import { createSessionsRepo } from "@nexus/sessions";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bareMain,
  branchThere,
  commitIn,
  createHarness,
  createSandbox,
  credentialCount,
  discardSandbox,
  dirThere,
  rmWorktree,
  stopSession,
  mergeSandbox,
  mutableGit,
  newProject,
  rawSandboxRow,
  sandboxDirOf,
  sandboxOf,
  SLOW_ASSISTANTS,
  until,
  type Harness,
  type Project,
} from "./testing/sandboxes.ts";
import { SESSIONS, rawSession, sessionsEvents, stageSessions } from "./testing/sessions.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 废弃（规格 A-57、A-58）：强制闸（未合入提交、未提交改动、目录已不在时规矩不变）、闸过了才强杀进程、
 * 杀完再数一遍未合入的提交、幂等、名字可再用（次序 2026-11-30 T-0042 改：原先是先强杀再查闸，
 * 被闸拦下的废弃也把代理杀了）。加 A-69 的两景（建沙盒、废弃在事务里抛错各自回滚）。
 * 2026-12-01（T-0065，A-57 勘误、A-77）：废弃之后把它的会话收起——带不带强制都一样，被闸拦下的不收。
 * 预算实测不在这里：2026-11-30 T-0039 起归 `sessions-perf.perf.test.ts`（`pnpm gate:perf`）。
 */

const ARCHIVED = "sessions.session.archived";
const HOST = { host: "127.0.0.1:4261" };

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let app: Awaited<ReturnType<typeof stageSessions>>;
let mutable: ReturnType<typeof mutableGit>;
let h: Harness;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  const root = await roots.fresh();
  mutable = mutableGit();
  app = await stageSessions(database.db, root, {
    sandboxQuota: 3,
    git: { git: mutable.runner },
  });
  h = createHarness(database.db, app, root);
}, 30_000);

afterAll(async () => {
  await app.sessions.service.shutdown();
  await roots.removeAll();
  await database.close();
});

async function project(): Promise<Project> {
  return newProject(h, "disc");
}

/** 一个会话此刻回给页面的样子（按编号读：已收起的照旧读得到，A-76）。 */
async function sessionView(
  projectId: string,
  sessionId: string,
  cookie: string,
): Promise<Record<string, unknown>> {
  const res = await app.app.request(SESSIONS.session(projectId, sessionId), {
    headers: { cookie, ...HOST },
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { session: Record<string, unknown> }).session;
}

describe("废弃（A-57、A-58）", () => {
  it("废弃之后它的会话收起（A-57 勘误、A-77）：不带强制的干净沙盒；清单里没有它，按编号读带着 archivedAt，事件一条", async () => {
    const p = await project();
    const sandbox = sandboxOf(await createSandbox(h, p, "arch-clean"));
    const baseline = (await sessionsEvents(database.db, ARCHIVED)).length;

    const discarded = await discardSandbox(h, p, sandbox.id);

    expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    expect((await rawSession(database.db, sandbox.sessionId))?.archived_at).not.toBeNull();
    const view = await sessionView(p.projectId, sandbox.sessionId, p.cookie);
    expect(view.archivedAt).not.toBe("");
    expect(view.status).toBe("stopped");
    const list = await app.app.request(SESSIONS.sessionsOf(p.projectId), {
      headers: { cookie: p.cookie, ...HOST },
    });
    const ids = ((await list.json()) as { sessions: Array<{ id: string }> }).sessions.map(
      (s) => s.id,
    );
    expect(ids).not.toContain(sandbox.sessionId);
    // 事件一条，键集合同规格 A-67 的表；操作者是点废弃的人（这个沙盒是他建的，所以等于行上的创建人）；
    // 和废弃事件是同一次请求（traceId 相同）、同一次落库。
    const events = (await sessionsEvents(database.db, ARCHIVED)).slice(baseline);
    expect(events).toHaveLength(1);
    expect(events[0]?.subject).toBe(sandbox.sessionId);
    expect(Object.keys(events[0]?.payload ?? {}).sort()).toEqual(
      ["actorId", "kind", "name", "projectId", "sessionId"].sort(),
    );
    expect(events[0]?.payload).toMatchObject({
      sessionId: sandbox.sessionId,
      projectId: p.projectId,
      kind: "sandbox",
      name: "arch-clean",
    });
    expect(events[0]?.payload.actorId).toBe(
      (await rawSession(database.db, sandbox.sessionId))?.created_by_id,
    );
    const discardedEvent = (await sessionsEvents(database.db, "sessions.sandbox.discarded")).find(
      (row) => row.subject === sandbox.id,
    );
    expect(events[0]?.trace_id).toBe(discardedEvent?.trace_id);
    // 再废弃一次（幂等的 200）不再收一次：事件还是一条。
    expect((await discardSandbox(h, p, sandbox.id)).status).toBe(200);
    expect((await sessionsEvents(database.db, ARCHIVED)).slice(baseline)).toHaveLength(1);
  }, 60_000);

  it("强制闸：有未合入提交 409、带 force 200；目录已不在时规矩不变；名字再用", async () => {
    const p = await project();
    const sandbox = sandboxOf(await createSandbox(h, p, "gate"));
    await commitIn(sandboxDirOf(h, p.projectId, "gate"), "没合入的一笔");
    const head = await bareMain(h, p.projectId);
    const refused = await discardSandbox(h, p, sandbox.id);
    expect(refused.status).toBe(409);
    expect(refused.error?.code).toBe("sessions_sandbox_unmerged");
    expect(refused.error?.details).toEqual({ commits: 1, dirty: false });
    // 目录被手工删掉：未合入提交的数照样从裸仓来（旧系统跳过检查是个洞，A-58 钉死这条不变）。
    await stopSession(h, p, sandbox.sessionId);
    await rmWorktree(sandboxDirOf(h, p.projectId, "gate"));
    const refusedAgain = await discardSandbox(h, p, sandbox.id);
    expect(refusedAgain.status).toBe(409);
    expect(refusedAgain.error?.details).toEqual({ commits: 1, dirty: false });
    const forced = await discardSandbox(h, p, sandbox.id, { force: true });
    expect(forced.status).toBe(200);
    expect(forced.body).toEqual({ ok: true });
    // 收场：分支删掉、默认分支没动、事件发了、名字可以再用。
    expect(await branchThere(h, p.projectId, "nexus-task/gate")).toBe(false);
    expect(await bareMain(h, p.projectId)).toBe(head);
    const events = await sessionsEvents(database.db, "sessions.sandbox.discarded");
    const discarded = events.find((row) => row.subject === sandbox.id);
    expect(Object.keys(discarded?.payload ?? {}).sort()).toEqual(
      ["actorId", "forced", "projectId", "sandboxId", "task", "unmergedCommits"].sort(),
    );
    expect(((discarded?.payload ?? {}) as Record<string, unknown>).forced).toBe(true);
    expect(((discarded?.payload ?? {}) as Record<string, unknown>).unmergedCommits).toBe(1);
    expect((await createSandbox(h, p, "gate")).status).toBe(201);
  }, 60_000);

  it("零提交但有未提交改动：不带 force 409（dirty 真），带 force 200；幂等再废弃 200", async () => {
    const p = await project();
    const sandbox = sandboxOf(await createSandbox(h, p, "dirty-gate"));
    await writeFile(join(sandboxDirOf(h, p.projectId, "dirty-gate"), "wip.txt"), "半截", "utf8");
    const refused = await discardSandbox(h, p, sandbox.id);
    expect(refused.status).toBe(409);
    expect(refused.error?.details).toEqual({ commits: 0, dirty: true });
    // 被闸拦下的那次不收起会话（收起只跟着成功的废弃走，A-77）。
    expect((await rawSession(database.db, sandbox.sessionId))?.archived_at).toBeNull();
    const archivedBefore = (await sessionsEvents(database.db, ARCHIVED)).length;
    expect((await discardSandbox(h, p, sandbox.id, { force: true })).status).toBe(200);
    // 幂等（A-57 的另一头）：再废弃一次还是 200。
    expect((await discardSandbox(h, p, sandbox.id, { force: true })).status).toBe(200);
    expect(await dirThere(sandboxDirOf(h, p.projectId, "dirty-gate"))).toBe(false);
    // 废弃后进程不在了：会话 stopped、凭据作废。
    const sessionRes = await app.app.request(SESSIONS.session(p.projectId, sandbox.sessionId), {
      headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
    });
    const sessionBody = (await sessionRes.json()) as {
      session: { status: string; archivedAt: string };
    };
    expect(sessionBody.session.status).toBe("stopped");
    expect(await credentialCount(database.db, sandbox.sessionId)).toBe(0);
    // 带强制的废弃同样连带收起（A-77：带不带强制都一样）；收起事件里是点废弃的人；重复的废弃不再发。
    expect(sessionBody.session.archivedAt).not.toBe("");
    const archived = (await sessionsEvents(database.db, ARCHIVED)).slice(archivedBefore);
    expect(archived).toHaveLength(1);
    expect(archived[0]?.payload).toMatchObject({
      sessionId: sandbox.sessionId,
      kind: "sandbox",
      name: "dirty-gate",
      actorId: (await rawSession(database.db, sandbox.sessionId))?.created_by_id,
    });
  }, 60_000);

  it("废弃时在跑的长回合代理被收掉，目录摘掉（A-57）", async () => {
    const busyApp = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      assistants: SLOW_ASSISTANTS,
      git: { git: mutable.runner },
    });
    try {
      const busyHarness: Harness = createHarness(database.db, busyApp, h.root);
      const { projectFor } = await import("./testing/sessions.ts");
      const { cookie, projectId } = await projectFor(database.db, busyApp, "sbx-kill-x");
      const p = { cookie, projectId, slug: "kill" };
      const sandbox = sandboxOf(await createSandbox(busyHarness, p, "kill-task"));
      const sent = await busyApp.app.request(SESSIONS.messages(projectId, sandbox.sessionId), {
        method: "POST",
        headers: { cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
        body: JSON.stringify({ text: "长回合干着" }),
      });
      expect(sent.status).toBe(201);
      await until(database.db, "代理进长回合", async () => {
        const fresh = await busyApp.app.request(SESSIONS.session(projectId, sandbox.sessionId), {
          headers: { cookie, host: "127.0.0.1:4261" },
        });
        return ((await fresh.json()) as { session: { working: boolean } }).session.working;
      });
      expect(await credentialCount(database.db, sandbox.sessionId)).toBeGreaterThan(0);
      const discarded = await discardSandbox(busyHarness, p, sandbox.id, { force: true });
      expect(discarded.status).toBe(200);
      // 会话 stopped、凭据作废（A-25 随进程结束删行）、目录摘掉。
      const fresh = await busyApp.app.request(SESSIONS.session(projectId, sandbox.sessionId), {
        headers: { cookie, host: "127.0.0.1:4261" },
      });
      expect(((await fresh.json()) as { session: { status: string } }).session.status).toBe(
        "stopped",
      );
      expect(await credentialCount(database.db, sandbox.sessionId)).toBe(0);
      expect(await dirThere(sandboxDirOf(h, projectId, "kill-task"))).toBe(false);
    } finally {
      await busyApp.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("同事务回滚（A-69 的建沙盒与废弃两景）", () => {
  function armedRepo(
    at: "insertSandbox" | "updateSandbox",
  ): SessionsRepo & { arm(): void; disarm(): void } {
    const real = createSessionsRepo();
    const armed = { v: false };
    const stub: SessionsRepo = {
      ...real,
      insertSandbox(ex, row) {
        const promise = real.insertSandbox(ex, row);
        if (armed.v && at === "insertSandbox") {
          return promise.then(() => {
            throw new Error("桩：写入后抛错");
          });
        }
        return promise;
      },
      updateSandbox(ex, id, patch) {
        if (armed.v && at === "updateSandbox") throw new Error("桩：记账处故意失败");
        return real.updateSandbox(ex, id, patch);
      },
    };
    return Object.assign(stub, {
      arm: (): void => {
        armed.v = true;
      },
      disarm: (): void => {
        armed.v = false;
      },
    });
  }

  it("建沙盒在事务里抛错：行、会话、事件都没有，盘上的树和分支也退场", async () => {
    const stub = armedRepo("insertSandbox");
    const boomApp = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      repo: stub,
      git: { git: mutable.runner },
    });
    try {
      const boomHarness: Harness = createHarness(database.db, boomApp, h.root);
      const p = await newProject(boomHarness, "rb");
      const head = await bareMain(h, p.projectId);
      const createdEvents = (await sessionsEvents(database.db, "sessions.sandbox.created")).length;
      stub.arm();
      const reply = await createSandbox(boomHarness, p, "rollback-task");
      stub.disarm();
      // 事务炸了是应用的 internal_error（2026-11-29，审查 D-02①：连码一起断，红时摊日志）。
      expect(reply.status, dumpWarnings(boomApp)).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      // 一行不落、一事不发；树和分支跟着退场——要么成、要么没发生。
      expect(await dirThere(sandboxDirOf(h, p.projectId, "rollback-task"))).toBe(false);
      expect(await branchThere(h, p.projectId, "nexus-task/rollback-task")).toBe(false);
      expect(await bareMain(h, p.projectId)).toBe(head);
      expect((await sessionsEvents(database.db, "sessions.sandbox.created")).length).toBe(
        createdEvents,
      );
    } finally {
      await boomApp.sessions.service.shutdown();
    }
  }, 60_000);

  it("废弃在事务里抛错：记录没标废弃、没发事件", async () => {
    const stub = armedRepo("updateSandbox");
    const boomApp = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      repo: stub,
      git: { git: mutable.runner },
    });
    try {
      const boomHarness: Harness = createHarness(database.db, boomApp, h.root);
      const p = await newProject(boomHarness, "rb2");
      const sandbox = sandboxOf(await createSandbox(boomHarness, p, "d-rollback"));
      const discardedEvents = (await sessionsEvents(database.db, "sessions.sandbox.discarded"))
        .length;
      stub.arm();
      const reply = await discardSandbox(boomHarness, p, sandbox.id, { force: true });
      stub.disarm();
      expect(reply.status, dumpWarnings(boomApp)).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      const row = await rawSandboxRow(database.db, sandbox.id);
      expect(row?.discarded_at).toBeNull();
      expect((await sessionsEvents(database.db, "sessions.sandbox.discarded")).length).toBe(
        discardedEvents,
      );
    } finally {
      await boomApp.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("预算实测（设计 04「预算」的例外：建 ≤500ms、合入/废弃 ≤2s）", () => {
  it("PERF 建沙盒与废弃的逐次毫秒（数字记模块卡）", async () => {
    const p = await project();
    const createSamples: number[] = [];
    const discardSamples: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const started = performance.now();
      const reply = await createSandbox(h, p, `perf-create-${String(i)}`);
      createSamples.push(performance.now() - started);
      expect(reply.status).toBe(201);
      const started2 = performance.now();
      expect((await discardSandbox(h, p, sandboxOf(reply).id)).status).toBe(200);
      discardSamples.push(performance.now() - started2);
    }
    // 直写 stdout（vitest 默认报告器在非 TTY 会吞 console.log；2026-11-29 实测）。
    process.stdout.write(
      `PERF 建沙盒 ${JSON.stringify(createSamples.map((n) => Math.round(n)))} 废弃 ${JSON.stringify(discardSamples.map((n) => Math.round(n)))}\n`,
    );
    const max = (samples: number[]): number => Math.max(...samples, 0);
    expect(max(createSamples)).toBeLessThan(5_000); // 闸只拦离谱的；真 p95 记模块卡。
    expect(max(discardSamples)).toBeLessThan(10_000);
  }, 120_000);

  it("PERF 合入的逐次毫秒（数字记模块卡）", async () => {
    const p = await project();
    const mergeSamples: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const task = `perf-merge-${String(i)}`;
      const sandbox = sandboxOf(await createSandbox(h, p, task));
      await commitIn(sandboxDirOf(h, p.projectId, task), "perf 一笔");
      const started = performance.now();
      const reply = await mergeSandbox(h, p, sandbox.id);
      mergeSamples.push(performance.now() - started);
      expect(reply.status).toBe(200);
    }
    process.stdout.write(`PERF 合入 ${JSON.stringify(mergeSamples.map((n) => Math.round(n)))}\n`);
    expect(Math.max(...mergeSamples, 0)).toBeLessThan(10_000);
  }, 120_000);
});
