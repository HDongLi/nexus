import type { DatabaseHandle } from "@nexus/db";
import { createProjectDocsRepo, type ProjectDocsRepo } from "@nexus/project-docs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import { clearProjects } from "./testing/projects.ts";
import {
  clearProjectDocs,
  docsEvents,
  readDocFile,
  uploadRows,
} from "./testing/project-docs-data.ts";
import {
  stageProjectDocs,
  type Person,
  type ProjectDocsStage,
} from "./testing/project-docs-stage.ts";

/**
 * 清扫与关停（规格 PD-39、PD-40；设计 10「清扫」，2026-12-03 T-0091）。时钟和定时器都是假的：拨表、把到点的定时器放掉、等那一轮收场。
 * 拨表一次跨过几个钟点时，中间到点的几只定时器并成一轮（一轮不叠着自己）——所以「每 60 分钟一轮」用一小时以内的步子一步步拨。
 * 关停那一条另起一个真进程（testing/project-docs-exit.ts）：真定时器、真关停，量到进程退出的毫秒数（任务书 §11 条款 15）。
 */

let database: DatabaseHandle;
let stage: ProjectDocsStage;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageProjectDocs(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

beforeEach(async () => {
  await clearProjectDocs(database.db);
  await clearProjects(database.db);
});

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const id = (reply: Awaited<ReturnType<Person["begin"]>>): string =>
  (reply.body as { upload: { id: string } }).upload.id;
const rowOf = async (uploadId: string) =>
  (await uploadRows(database.db)).find((row) => row.id === uploadId);

describe("清扫的两条规则（规格 PD-39、PD-40）", () => {
  it("开传后拨 13 小时、拨一轮：记录失败、原因含「没有动静」、盘上的字节还在；按 PD-14 再开传同尺寸续传；清扫不发事件", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("sweep-idle");
    const uploadId = id(await alice.begin(projectId, "半截.bin", 100));
    await alice.chunk(projectId, uploadId, 0, new Uint8Array(30));
    const eventsBefore = (await docsEvents(database.db)).length;
    expect(stage.app.projectDocs.service.sweeper.state()).toEqual({
      scheduled: true,
      running: false,
    });
    await stage.advance(13 * HOUR);
    expect(await rowOf(uploadId)).toMatchObject({
      status: "failed",
      reason: "长时间没有动静",
    });
    expect((await rowOf(uploadId))?.finished_at).not.toBeNull();
    expect(await readDocFile(stage.root, projectId, "半截.bin")).toHaveLength(30);
    expect((await docsEvents(database.db)).length).toBe(eventsBefore);
    const resumed = await alice.begin(projectId, "半截.bin", 100);
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({
      conflict: false,
      offset: 30,
      upload: { id: uploadId, status: "uploading" },
    });
  });

  it("离最后一次活动 12 小时少 1 秒跑一轮不清、多 1 秒才清（用的是记下的活动时刻，不看盘）", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("sweep-edge");
    const uploadId = id(await alice.begin(projectId, "edge.bin", 100));
    await alice.chunk(projectId, uploadId, 0, new Uint8Array(10));
    stage.clock.tick(12 * HOUR - 1000);
    await stage.sweepNow();
    expect((await rowOf(uploadId))?.status).toBe("uploading");
    stage.clock.tick(2000);
    await stage.sweepNow();
    expect(await rowOf(uploadId)).toMatchObject({
      status: "failed",
      received_bytes: 10,
    });
  });

  it("完成的记录 23 小时后还在、25 小时后拨一轮没了；再开传同尺寸冲突；被取代的记录同样到点删", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("sweep-ttl");
    const uploadId = id(await alice.begin(projectId, "done.bin", 5));
    await alice.chunk(projectId, uploadId, 0, new Uint8Array(5));
    expect((await alice.finish(projectId, uploadId)).status).toBe(200);
    await stage.advance(23 * HOUR);
    expect((await rowOf(uploadId))?.status).toBe("done");
    await stage.advance(2 * HOUR);
    expect(await rowOf(uploadId)).toBeUndefined();
    // 记录删了，盘上的文件不动；没有记录在，同尺寸的再开传是冲突（规格 PD-14）
    expect(await readDocFile(stage.root, projectId, "done.bin")).toHaveLength(5);
    const again = await alice.begin(projectId, "done.bin", 5);
    expect(again.body).toEqual({ upload: null, conflict: true, size: 5 });
    const superseded = id(await alice.begin(projectId, "chain.bin", 5));
    const newer = id(await alice.begin(projectId, "chain.bin", 5, true));
    expect(await rowOf(superseded)).toMatchObject({
      status: "canceled",
      reason: "被新上传取代",
    });
    await stage.advance(25 * HOUR);
    expect(await rowOf(superseded)).toBeUndefined();
    expect((await rowOf(newer))?.status).toBe("failed");
  });

  it("没有请求时清扫也照跑：启动跑了一轮，之后每满 60 分钟一轮（数 failIdle 被叫了几次）", async () => {
    let rounds = 0;
    const real = createProjectDocsRepo();
    const repo: ProjectDocsRepo = {
      ...real,
      failIdle: (ex, before, reason, at) => {
        rounds += 1;
        return real.failIdle(ex, before, reason, at);
      },
    };
    const local = await stageProjectDocs(database.db, {
      projectDocs: { repo },
      troupe: stage,
    });
    try {
      expect(rounds).toBe(1);
      const sweeper = local.app.projectDocs.service.sweeper;
      expect(sweeper.state()).toEqual({ scheduled: true, running: false });
      const projectId = await local.alice.newProject("sweep-unattended");
      const uploadId = id(await local.alice.begin(projectId, "quiet.bin", 100));
      await local.advance(59 * MINUTE);
      expect(rounds).toBe(1);
      await local.advance(MINUTE);
      expect(rounds).toBe(2);
      expect((await rowOf(uploadId))?.status).toBe("uploading");
      expect(sweeper.state()).toEqual({ scheduled: true, running: false });
      // 之后每满一小时一轮（每轮结束才约下一轮）；到第 12 小时那一轮，活动时刻正好是「现在减 12 小时」，清掉
      for (let hour = 2; hour <= 11; hour++) {
        await local.advance(HOUR);
        expect(rounds).toBe(hour + 1);
      }
      expect((await rowOf(uploadId))?.status).toBe("uploading");
      await local.advance(HOUR);
      expect(rounds).toBe(13);
      expect((await rowOf(uploadId))?.status).toBe("failed");
      expect(sweeper.state()).toEqual({ scheduled: true, running: false });
    } finally {
      await local.close();
    }
  });
});

describe("关停（任务书 §11 条款 15；设计 10「清扫」）", () => {
  it("在跑的那一轮卡住时关停：定时器先清，等到 2 秒的时限就放手；那一轮之后跑完也不再约", async () => {
    let release = (): void => undefined;
    let calls = 0;
    const real = createProjectDocsRepo();
    const repo: ProjectDocsRepo = {
      ...real,
      // 起应用时启动那一轮是第一次调：照真做；之后的一次（测试直接拨的那一轮）卡住不放。
      failIdle: async (ex, before, reason, at) => {
        calls += 1;
        if (calls >= 2) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return real.failIdle(ex, before, reason, at);
      },
    };
    const baseline = stage.timers.pendingCount();
    const local = await stageProjectDocs(database.db, {
      projectDocs: { repo },
      troupe: stage,
    });
    try {
      const sweeper = local.app.projectDocs.service.sweeper;
      const round = sweeper.sweepNow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sweeper.state()).toEqual({ scheduled: true, running: true });
      let settled = false;
      const stopping = local.app.projectDocs.service.shutdown().then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sweeper.state().scheduled).toBe(false);
      expect(settled).toBe(false);
      // 时限 2 秒：差 1 毫秒到点不放，到点才放（等待用的那只定时器也登记在同一个队列上）
      local.clock.tick(1999);
      local.timers.fire();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      local.clock.tick(1);
      local.timers.fire();
      await stopping;
      expect(settled).toBe(true);
      // 放手不等于那一轮完了：它还卡在仓储上
      expect(sweeper.state()).toEqual({ scheduled: false, running: true });
      // 那一轮终于跑完：也不再约下一轮；整个应用收掉之后定时器队列回到起点的只数
      release();
      await round;
      expect(sweeper.state()).toEqual({ scheduled: false, running: false });
      await local.stop();
      expect(local.timers.pendingCount()).toBe(baseline);
    } finally {
      release();
      await local.close();
    }
  });

  it("带清扫的应用：关停返回之后进程 10 秒内自己退出（真定时器、真进程；不调 process.exit）", async () => {
    const script = fileURLToPath(new URL("./testing/project-docs-exit.ts", import.meta.url));
    const child = spawn(process.execPath, [script], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const exited = new Promise<{ code: number | null; at: number }>((resolve) => {
      child.on("exit", (code) => resolve({ code, at: performance.now() }));
    });
    // 子进程退不出去的话不能把它留在这个机器上：45 秒还没退就结束它（用例自己也红）。
    const watchdog = setTimeout(() => child.kill(), 45_000);
    // 子进程在关停返回那一刻写一行记号：从记号到进程退出的毫秒数才是条款 15 量的那一段（开库和迁移不算在内）。
    let markedAt: number | undefined;
    await new Promise<void>((resolve, reject) => {
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (markedAt === undefined && chunk.includes("shutdown-done")) {
          markedAt = performance.now();
          resolve();
        }
      });
      child.on("error", reject);
      void exited.then(({ code }) => {
        if (markedAt === undefined)
          reject(new Error(`进程没写记号就退了（退出码 ${String(code)}）：${stderr}`));
      });
    });
    const exit = await exited;
    clearTimeout(watchdog);
    expect(exit.code, stderr).toBe(0);
    expect(markedAt).toBeDefined();
    expect(exit.at - (markedAt ?? exit.at), "从关停返回到进程退出的毫秒数").toBeLessThan(10_000);
  }, 60_000);
});
