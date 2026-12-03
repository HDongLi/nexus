import {
  createDataJobsRepo,
  emitThroughGate,
  type DataJobsDeps,
  type DataJobsRepo,
} from "@nexus/data-jobs";
import type { DatabaseHandle } from "@nexus/db";
import { createEventLog } from "@nexus/event-log";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dataJobsEvents,
  jobRow,
  jobRows,
  stageDataJobs,
  type DataJobsStage,
  type EventRow,
} from "./testing/data-jobs-stage.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";

/**
 * 六个事件、事件里不带路径和原文、写库和发事件同一个事务（规格 DJ-05、DJ-60 到 DJ-62；设计 09「事件」，2026-12-03 T-0089）。
 * 事件直读事件表：类型、source、subject、payload 的键集合、traceId 和响应头的请求号对照。
 */

const RAW = "/srv/secret/raw-body-of-the-project";
const BIZ = "biz-value-nobody-should-see";
let database: DatabaseHandle;
let stage: DataJobsStage;
const db = () => database.db;
const keysOf = (event: EventRow | undefined): string[] => Object.keys(event?.payload ?? {}).sort();
const latestId = async (): Promise<string> => {
  const row = (await jobRows(db())).at(-1);
  if (row === undefined) throw new Error("没有工单");
  return row.id;
};
const settleSql = (id: string): Promise<unknown> =>
  db().execute(sql`update data_jobs set status = 'failed', reason = '用例收尾' where id = ${id}`);

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDataJobs(database.db);
  const serverId = await stage.server("app-host");
  await stage.deployed(stage.projectId, serverId, stage.project.port);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("六个事件（规格 DJ-60）", () => {
  it("收齐、派出、完成：三个事件的 source、subject、键集合照表；queued 带 actorId、traceId 是上传回应的请求号；另两个是派工器发的，不带", async () => {
    const reply = await stage.alice.upload({ app: "demo-app", filename: "flow.bin" }, "payload");
    expect(reply.status).toBe(200);
    const id = await latestId();
    await stage.drain();
    expect(await jobRow(db(), id)).toMatchObject({ status: "done" });
    const events = await dataJobsEvents(db(), id);
    expect(
      events.map((event) => [event.type, event.source, event.subject, event.trace_id]),
    ).toEqual([
      ["data-jobs.job.queued", "data-jobs", id, reply.requestId],
      ["data-jobs.job.started", "data-jobs", id, null],
      ["data-jobs.job.succeeded", "data-jobs", id, null],
    ]);
    expect(keysOf(events[0])).toEqual([
      "actorId",
      "attempt",
      "dataJobId",
      "filename",
      "kind",
      "projectId",
    ]);
    expect(events[0]?.payload).toMatchObject({
      dataJobId: id,
      projectId: stage.projectId,
      kind: "ingest",
      filename: "flow.bin",
      attempt: 1,
      actorId: stage.alice.id,
    });
    expect(keysOf(events[1])).toEqual(["attempt", "dataJobId", "kind", "projectId"]);
    expect(keysOf(events[2])).toEqual(["dataJobId", "durationMs", "kind", "projectId", "size"]);
    expect(events[2]?.payload).toMatchObject({ kind: "ingest", size: 7, durationMs: 0 });
  }, 30_000);

  it("取消：一个 canceled 事件，键四个、带 actorId、traceId 是取消回应的请求号；重试：一个 queued 事件，attempt 是 2", async () => {
    expect((await stage.alice.upload({ app: "demo-app", filename: "c.bin" }, "c")).status).toBe(
      200,
    );
    const canceled = await latestId();
    const reply = await stage.alice.request(`/api/v1/data-jobs/${canceled}/cancel`, {
      method: "POST",
    });
    expect(reply.status).toBe(200);
    const events = await dataJobsEvents(db(), canceled);
    expect(events.map((event) => event.type)).toEqual([
      "data-jobs.job.queued",
      "data-jobs.job.canceled",
    ]);
    expect(events.at(-1)).toMatchObject({
      source: "data-jobs",
      subject: canceled,
      trace_id: reply.requestId,
      payload: {
        dataJobId: canceled,
        projectId: stage.projectId,
        kind: "ingest",
        actorId: stage.alice.id,
      },
    });
    stage.project.set("ingest", { status: 500, body: RAW });
    expect((await stage.alice.upload({ app: "demo-app", filename: "r.bin" }, "r")).status).toBe(
      200,
    );
    const retried = await latestId();
    await stage.drain();
    stage.project.set("ingest", { status: 200 });
    const before = (await dataJobsEvents(db(), retried)).length;
    expect(
      (await stage.alice.request(`/api/v1/data-jobs/${retried}/retry`, { method: "POST" })).status,
    ).toBe(200);
    const queuedAgain = await dataJobsEvents(db(), retried);
    expect(queuedAgain).toHaveLength(before + 1);
    expect(queuedAgain.at(-1)).toMatchObject({
      type: "data-jobs.job.queued",
      payload: { attempt: 2, actorId: stage.alice.id },
    });
    await stage.drain();
  }, 30_000);

  it("失败：cause 归族——工程回 500 是 bad_response；没有发成过的绑定是 unreachable（派工时）；收不全是 short_read（带上传回应的请求号）", async () => {
    stage.project.set("export", { status: 500, body: RAW });
    expect((await stage.alice.exportJob({ app: "demo-app" })).status).toBe(200);
    const bad = await latestId();
    await stage.drain();
    stage.project.set("export", { status: 200 });
    expect((await dataJobsEvents(db(), bad)).at(-1)).toMatchObject({
      type: "data-jobs.job.failed",
      source: "data-jobs",
      subject: bad,
      trace_id: null,
      payload: {
        dataJobId: bad,
        projectId: stage.projectId,
        kind: "export",
        cause: "bad_response",
      },
    });
    await db().execute(sql`delete from deploy_bindings where project_id = ${stage.projectId}`);
    expect((await stage.alice.upload({ app: "demo-app" }, "n")).status).toBe(200);
    const noTarget = await latestId();
    await stage.drain();
    expect((await dataJobsEvents(db(), noTarget)).at(-1)).toMatchObject({
      type: "data-jobs.job.failed",
      payload: { cause: "unreachable" },
    });
    const serverId = await stage.server("app-host-2");
    await stage.deployed(stage.projectId, serverId, stage.project.port);
    const short = await stage.alice.request("/api/datajobs?app=demo-app&filename=s.bin", {
      method: "POST",
      bytes: "abc",
      headers: { "content-type": "application/octet-stream", "content-length": "10" },
    });
    expect(short.status).toBe(400);
    const failed = (await jobRows(db())).find((row) => row.filename === "s.bin");
    expect((await dataJobsEvents(db(), failed?.id ?? "")).at(-1)).toMatchObject({
      type: "data-jobs.job.failed",
      trace_id: short.requestId,
      payload: { kind: "ingest", cause: "short_read" },
    });
  }, 30_000);
});

describe("事件、回应、原因里不带路径和原文（规格 DJ-05、DJ-61）", () => {
  it("工程回带路径的报错、业务参数带自己的值：事件、原因、回应里都没有暂存根、交接目录、工程的原文；事件里也没有业务参数的值；日志里有带工单编号的原文", async () => {
    const pathsAndRaw = [stage.stagingRoot, stage.handoffRoot, RAW];
    const responses: string[] = [];
    stage.project.set("export", { status: 500, body: RAW });
    const exported = await stage.alice.exportJob(
      { app: "demo-app", filename: "e.zip" },
      { ids: [1], note: BIZ },
    );
    responses.push(JSON.stringify(exported.body));
    const id = await latestId();
    await stage.drain();
    stage.project.set("export", { status: 200 });
    for (const path of [
      `/api/v1/data-jobs/${id}`,
      `/api/v1/data-jobs/${id}/download`,
      `/api/v1/projects/${stage.projectId}/data-jobs`,
    ])
      responses.push(JSON.stringify((await stage.alice.request(path)).body));
    responses.push(JSON.stringify((await stage.alice.compatList("?app=demo-app")).body));
    const row = await jobRow(db(), id);
    expect(row?.status, dumpWarnings(stage.app)).toBe("failed");
    responses.push(row?.reason ?? "");
    // 事件里连业务参数的值都不出现（规格 DJ-61）；页面一族读一条时回调用者自己给的 params（规格「几样形状」的十五个键之一），不在这一条的禁令里。
    const records: string[] = (await dataJobsEvents(db(), id)).map((event) =>
      JSON.stringify(event),
    );
    expect(records.length).toBe(3);
    // 工程的原文只进日志，连同工单编号：排障的人看得到，调用方看不到。
    const logged = stage.app.log
      .entries()
      .filter(
        (entry) => entry.dataJobId === id && JSON.stringify(entry.body ?? "").includes("secret"),
      );
    expect(logged.length).toBeGreaterThan(0);
    for (const body of [...responses, ...records])
      for (const secret of pathsAndRaw) expect(body, secret).not.toContain(secret);
    for (const record of records) expect(record).not.toContain(BIZ);
  }, 30_000);
});

describe("发事件之前先过形状：闸是接着的（规格 DJ-61；2026-12-03 审查 D-05）", () => {
  it("对着真的库和事件日志：多一个键（交接路径）的完成事件在写进事件表之前被拒；合形状的照发", async () => {
    // 探针按应用装模块时的同一段接线发事件（emitThroughGate）：这里给它同一个库和真的事件日志。
    const refuse = async (): Promise<never> => {
      throw new Error("这一幕不该碰执行器和别的模块");
    };
    const deps = {
      db: db(),
      eventLog: createEventLog({ db: db() }),
      canSeeProject: async () => true,
      bySlug: async () => undefined,
      visibleProjects: async () => [],
      deployedTarget: async () => undefined,
      servers: { connectionOf: async () => undefined, factsOf: async () => undefined },
      executor: { configured: true, run: refuse, upload: refuse, download: refuse },
      stagingRoot: "/tmp/unused",
    } as unknown as DataJobsDeps;
    // 形状里编号要合 UUID（版本 4、变体位对）：随便拼的会被闸拒，起不到「合形状的照发」的作用。
    const probe = "0123abcd-1111-4222-8333-444444444444";
    const base = { dataJobId: probe, projectId: stage.projectId, kind: "ingest" } as const;
    const emit = (payload: Record<string, unknown>): Promise<unknown> =>
      db().transaction((tx) =>
        emitThroughGate(deps, tx, "data-jobs.job.succeeded", probe, payload),
      );
    await expect(emit({ ...base, size: 1, durationMs: 1, path: "/srv/x" })).rejects.toThrow(
      "不合形状",
    );
    expect(await dataJobsEvents(db(), probe)).toEqual([]);
    await emit({ ...base, size: 1, durationMs: 1 });
    expect(await dataJobsEvents(db(), probe)).toMatchObject([
      { type: "data-jobs.job.succeeded", source: "data-jobs", subject: probe },
    ]);
    await db().execute(sql`delete from events where subject = ${probe}`);
  });
});

/** 写入之后故意抛错的仓储：武装之后命中的方法真写完再抛，直到解除武装。 */
function throwingRepo(real: DataJobsRepo): {
  repo: DataJobsRepo;
  arm(match: (method: string, status?: string) => boolean): void;
  disarm(): void;
} {
  let armed: ((method: string, status?: string) => boolean) | undefined;
  const hit = (method: string, status?: string): void => {
    if (armed?.(method, status) === true) throw new Error("写入之后故意抛错");
  };
  return {
    arm: (match) => {
      armed = match;
    },
    disarm: () => {
      armed = undefined;
    },
    repo: {
      ...real,
      async transition(tx, id, from, patch) {
        const row = await real.transition(tx, id, from, patch);
        hit("transition", patch.status);
        return row;
      },
      async claim(tx, id, patch) {
        const row = await real.claim(tx, id, patch);
        hit("claim");
        return row;
      },
    },
  };
}

describe("写库和发事件同一个事务（规格 DJ-62）", () => {
  let thrower: ReturnType<typeof throwingRepo>;
  let app: Awaited<ReturnType<typeof stageDataJobs>>;
  const eventsTotal = async (): Promise<number> => (await dataJobsEvents(db())).length;

  beforeAll(async () => {
    thrower = throwingRepo(createDataJobsRepo());
    app = await stageDataJobs(db(), { repo: thrower.repo, project: stage.project });
  }, 60_000);
  afterAll(async () => {
    await app?.close();
  });

  it("收齐、取消、重试：仓储写入后抛错，各回 500；工单状态没变、事件表没有新行", async () => {
    thrower.arm((_method, status) => status === "queued");
    const upload = await app.alice.upload({ app: "demo-app", filename: "rollback.bin" }, "x");
    expect(upload.status).toBe(500);
    expect(upload.error?.code).toBe("internal_error");
    const received = (await jobRows(db())).find((row) => row.filename === "rollback.bin");
    expect(received?.status).toBe("receiving");
    expect(await dataJobsEvents(db(), received?.id ?? "")).toEqual([]);
    await settleSql(received?.id ?? "");
    thrower.disarm();

    expect(
      (await app.alice.upload({ app: "demo-app", filename: "to-cancel.bin" }, "x")).status,
    ).toBe(200);
    const open = (await jobRows(db())).find((row) => row.filename === "to-cancel.bin");
    thrower.arm((_method, status) => status === "canceled");
    expect(
      (await app.alice.request(`/api/v1/data-jobs/${open?.id ?? ""}/cancel`, { method: "POST" }))
        .status,
    ).toBe(500);
    expect(await jobRow(db(), open?.id ?? "")).toMatchObject({ status: "queued" });
    thrower.disarm();

    thrower.disarm();
    stage.project.set("ingest", { status: 500 });
    await app.drain();
    stage.project.set("ingest", { status: 200 });
    expect(await jobRow(db(), open?.id ?? "")).toMatchObject({ status: "failed" });
    const before = await eventsTotal();
    thrower.arm((_method, status) => status === "queued");
    expect(
      (await app.alice.request(`/api/v1/data-jobs/${open?.id ?? ""}/retry`, { method: "POST" }))
        .status,
    ).toBe(500);
    expect(await jobRow(db(), open?.id ?? "")).toMatchObject({ status: "failed", attempt: 1 });
    expect(await eventsTotal()).toBe(before);
    thrower.disarm();
  }, 30_000);

  it("派出、完成、失败：一拍里写入后抛错，工单状态没变、事件表没有新行、日志里有带工单编号的错；解除之后下一拍照常派出", async () => {
    thrower.disarm();
    expect((await app.alice.upload({ app: "demo-app", filename: "claim.bin" }, "x")).status).toBe(
      200,
    );
    const claim = (await jobRows(db())).find((row) => row.filename === "claim.bin");
    const claimId = claim?.id ?? "";
    // 此刻它只有自己那条 queued 事件；领单的写入被回滚，started 没有发出去。
    let before = await eventsTotal();
    thrower.arm((method) => method === "claim");
    await app.tick();
    expect(await jobRow(db(), claimId)).toMatchObject({ status: "queued", started_at: null });
    expect(await eventsTotal()).toBe(before);
    expect(
      app.app.log.entries().some((entry) => entry.dataJobId === claimId && entry.level === 50),
    ).toBe(true);
    thrower.disarm();
    await app.drain();
    expect(await jobRow(db(), claimId)).toMatchObject({ status: "done" });
    expect(await eventsTotal()).toBe(before + 2);

    before = await eventsTotal();
    expect((await app.alice.upload({ app: "demo-app", filename: "settle.bin" }, "x")).status).toBe(
      200,
    );
    const settle = (await jobRows(db())).find((row) => row.filename === "settle.bin");
    const settleId = settle?.id ?? "";
    // 这一拍里改状态的写入都抛（完成的，和跟着来的失败的）：什么都不落，状态停在在跑。
    thrower.arm((method) => method === "transition");
    await app.tick();
    expect(await jobRow(db(), settleId)).toMatchObject({ status: "running" });
    expect(await eventsTotal()).toBe(before + 2);
    expect(
      app.app.log
        .entries()
        .filter((entry) => entry.msg === "这条工单的步骤没有跑完" && entry.dataJobId === settleId)
        .length,
    ).toBe(1);
    await settleSql(settleId);
    thrower.disarm();

    before = await eventsTotal();
    expect((await app.alice.upload({ app: "demo-app", filename: "fail.bin" }, "x")).status).toBe(
      200,
    );
    const fail = (await jobRows(db())).find((row) => row.filename === "fail.bin");
    const failId = fail?.id ?? "";
    stage.project.set("ingest", { status: 500 });
    thrower.arm((_method, status) => status === "failed");
    await app.tick();
    stage.project.set("ingest", { status: 200 });
    expect(await jobRow(db(), failId)).toMatchObject({ status: "running" });
    expect(await eventsTotal()).toBe(before + 2);
    thrower.disarm();
    await settleSql(failId);
  }, 30_000);
});
