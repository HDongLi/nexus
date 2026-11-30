import type { DatabaseHandle, Db } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { bindingIdOf, releaseIdOf, releaseRow } from "./testing/deploy-tables.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { dispatchTask } from "./testing/queue-dispatch.ts";
import { act, FAST_READY, type QueueStage } from "./testing/queue-stage.ts";
import { createHarness, newProject } from "./testing/sandboxes.ts";
import { TEST_ASSISTANTS } from "./testing/sessions.ts";

/**
 * 在途的队列任务不拦发布（规格 RL-38）：发布发的是此刻默认分支上的那个提交，任务没合入就不在里面。
 * 用队列的测试件派一条真在跑的任务（起真的假助手进程），再走发布的预检和发起。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db, { assistants: TEST_ASSISTANTS, queueTuning: FAST_READY });
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("工程有在跑的队列任务（规格 RL-38）", () => {
  it("任务在跑：预检 deployable 真、reasons 空；发起 202 并发成，commit 等于此刻默认分支的最新提交", async () => {
    const h = createHarness(db(), stage.app, stage.projectsRoot);
    const p = await newProject(h, "dq");
    const head = await stage.pushFiles(p.projectId, {
      "nexus.deploy.json": declaration(),
      "README.md": "# 有任务在跑\n",
    });
    const serverId = await stage.chief.server(fresh("dq-srv"), { connection: ownHost("dq") });
    const bindingId = bindingIdOf(await stage.chief.bind(p.projectId, serverId));
    // 队列的测试件认的是队列现场的形状：把发布现场包成它要的样子（同一个应用、同一只假定时器）。
    const q: QueueStage = {
      app: stage.app,
      h,
      harnessDb: () => database.db,
      clock: stage.clock,
      timers: stage.timers,
      tick: () => stage.app.queue.dispatcher.runTick(),
      async fire() {
        stage.timers.fire();
        await stage.app.queue.dispatcher.whenIdle();
      },
      async stop() {},
    };
    const task = await dispatchTask(q, p, "一段说明");
    expect(task.row.status).toBe("running");
    try {
      const preflight = await stage.chief.preflight(bindingId);
      expect(preflight.status).toBe(200);
      expect(preflight.body).toMatchObject({ preflight: { deployable: true, reasons: [] } });
      const id = releaseIdOf(await stage.chief.release(bindingId));
      await stage.settled();
      expect(await releaseRow(db(), id)).toMatchObject({ status: "succeeded", commit: head });
      expect((await stage.chief.detail(id)).status).toBe(200);
    } finally {
      await act(stage.app.app, p.cookie, p.projectId, task.taskId, "cancel");
    }
  }, 90_000);
});
