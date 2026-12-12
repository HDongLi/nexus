import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { createEventLog, type EventLog } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  StalkerError,
  createStalkerModule,
  type StalkerCaller,
  type StalkerModule,
} from "./index.ts";

/**
 * modules/stalker DEMO 深化单测（2026-12-12 T-0135，设计 §3.1–§3.3）：
 * 父子并发嵌套事务树（派生不耗父单跳数、全结同事务唤醒）、道义违约二分计数、
 * 组织拓扑派单岗位死线同步。只经 ./index.ts 出口，跑在内存 PGlite 上。
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../apps/api/drizzle", import.meta.url));

const ADMIN: StalkerCaller = {
  id: "a0000000-0000-4000-8000-000000000001",
  isAdmin: true,
  groupIds: [],
};
const PROJ_ADMIN: StalkerCaller = {
  id: "a0000000-0000-4000-8000-000000000002",
  isAdmin: false,
  groupIds: [],
};
const OUTSIDER: StalkerCaller = {
  id: "a0000000-0000-4000-8000-000000000003",
  isAdmin: false,
  groupIds: [],
};
const SUBMITTER: StalkerCaller = {
  id: "a0000000-0000-4000-8000-000000000004",
  isAdmin: false,
  groupIds: [],
};
const PROJECT_ID = "b0000000-0000-4000-8000-000000000001";

let dbHandle: DatabaseHandle;
let eventLog: EventLog;
let nowMs = Date.parse("2026-12-12T08:00:00.000Z");

function makeModule(): StalkerModule {
  return createStalkerModule({
    db: dbHandle.db,
    eventLog,
    canEditProject: async (caller, pid) => caller.id === PROJ_ADMIN.id && pid === PROJECT_ID,
    listEditableProjectIds: async (caller) => (caller.id === PROJ_ADMIN.id ? [PROJECT_ID] : []),
    isProjectAdmin: async (pid, uid) => pid === PROJECT_ID && uid === PROJ_ADMIN.id,
    now: () => new Date(nowMs),
  });
}

async function eventsOfType(type: string): Promise<Array<Record<string, unknown>>> {
  const all = await eventLog.listAfter({ afterId: 0, limit: 10_000 });
  return all.filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
}

beforeAll(async () => {
  dbHandle = await createDatabase({});
  await runMigrations(dbHandle, MIGRATIONS_DIR);
  eventLog = createEventLog({ db: dbHandle.db });
}, 30_000);

afterAll(async () => {
  await dbHandle.close();
});

describe("modules/stalker 父子并发嵌套事务树", () => {
  it("派生子单不动父单矩阵态/球权/hop_count、父单挂 awaiting_child；按幂等键去重；全部子单 declare 后同事务唤醒一次", async () => {
    const mod = makeModule();
    // 父单：反馈开卷带提单人，再被拓扑派单式 directive，跳数先打到 1
    const fbId = randomUUID();
    await eventLog.emit({
      type: "feedback.item.created",
      source: "feedback",
      subject: fbId,
      payload: { itemId: fbId, projectId: PROJECT_ID, type: "bug", actorId: SUBMITTER.id },
      occurredAt: new Date(nowMs).toISOString(),
    });
    await mod.service.syncNow();
    const parentKey = `feedback:${fbId}`;
    await mod.service.recordStep(PROJ_ADMIN, {
      correlationKey: parentKey,
      toState: "directive",
      direction: "down",
      summary: "工程管理员下达指令",
      idempotencyKey: "p-dr-1",
    });
    const parentBefore = (
      await mod.service.recordStep(PROJ_ADMIN, {
        correlationKey: parentKey,
        toState: "directive",
        direction: "down",
        summary: "转呈再下达（耗 1 跳）",
        idempotencyKey: "p-dr-2",
      })
    ).item;
    expect(parentBefore.hopCount).toBe(1);

    nowMs += 1_000;
    const req = await mod.service.createSubitem(PROJ_ADMIN, parentBefore.id, {
      kind: "request",
      title: "子请示：是否允许改动导出接口",
      summary: "需要工程管理员裁决接口变更",
      idempotencyKey: "sub-req-1",
    });
    expect(req.deduplicated).toBe(false);
    expect(req.item).toMatchObject({
      parentItemId: parentBefore.id,
      sourceKind: "subitem",
      matrixState: "request",
      ballKind: "project_admin",
      projectId: PROJECT_ID,
    });
    expect(req.item.correlationKey.startsWith(`${parentKey}:sub:`)).toBe(true);
    expect(req.parent).toMatchObject({
      matrixState: parentBefore.matrixState,
      ballKind: parentBefore.ballKind,
      ballTargetId: parentBefore.ballTargetId,
      ballLabel: parentBefore.ballLabel,
      hopCount: 1,
      executionStage: "awaiting_child",
    });

    const replay = await mod.service.createSubitem(PROJ_ADMIN, parentBefore.id, {
      kind: "request",
      title: "重发",
      summary: "重发",
      idempotencyKey: "sub-req-1",
    });
    expect(replay.deduplicated).toBe(true);
    expect(replay.item.id).toBe(req.item.id);

    nowMs += 1_000;
    const qry = await mod.service.createSubitem(ADMIN, parentBefore.id, {
      kind: "query",
      title: "子提问：复现步骤",
      summary: "请提单人补充复现步骤",
      idempotencyKey: "sub-qry-1",
    });
    // 子提问默认把球交给父单的提单人
    expect(qry.item).toMatchObject({ matrixState: "query", ballKind: "submitter" });
    expect(qry.item.ballTargetId).toBe(SUBMITTER.id);

    const detail = await mod.service.getItem(PROJ_ADMIN, parentBefore.id);
    expect(detail?.subitems.map((i) => i.id)).toEqual([req.item.id, qry.item.id]);
    expect(detail?.item.hopCount).toBe(1);
    const childDetail = await mod.service.getItem(PROJ_ADMIN, qry.item.id);
    expect(childDetail?.parent?.id).toBe(parentBefore.id);
    expect(childDetail?.subitems).toEqual([]);

    // 收口第一张：父单仍挂起
    await mod.service.recordStep(PROJ_ADMIN, {
      correlationKey: req.item.correlationKey,
      toState: "declare",
      direction: "down",
      resolution: "completed",
      summary: "准许改动",
      idempotencyKey: "sub-req-close",
    });
    expect((await mod.service.getItem(ADMIN, parentBefore.id))?.item.executionStage).toBe(
      "awaiting_child",
    );
    expect(await eventsOfType("stalker.subitem.settled")).toHaveLength(0);

    // 收口第二张（Qu → Rp → Dc 两步过闸）：父单同事务恢复，矩阵态与跳数不变
    await mod.service.recordStep(PROJ_ADMIN, {
      correlationKey: qry.item.correlationKey,
      toState: "report",
      direction: "peer",
      summary: "已补充复现步骤",
      idempotencyKey: "sub-qry-rp",
    });
    await mod.service.recordStep(PROJ_ADMIN, {
      correlationKey: qry.item.correlationKey,
      toState: "declare",
      direction: "down",
      resolution: "completed",
      summary: "答复已收到",
      idempotencyKey: "sub-qry-dc",
    });
    const woke = (await mod.service.getItem(ADMIN, parentBefore.id))!.item;
    expect(woke).toMatchObject({
      executionStage: "idle",
      matrixState: parentBefore.matrixState,
      hopCount: 1,
      isTerminal: false,
    });
    const settled = await eventsOfType("stalker.subitem.settled");
    expect(settled).toEqual([
      {
        parentItemId: parentBefore.id,
        settledChildItemId: qry.item.id,
        totalSubitems: 2,
        projectId: PROJECT_ID,
        parentState: "directive",
        restoredExecutionStage: "idle",
      },
    ]);
    expect(await eventsOfType("stalker.item.opened")).toHaveLength(2);
  });

  it("门禁：不可见回 404 stalker_item_not_found、只读（仅提单人）回 403、父单已封存回 409", async () => {
    const mod = makeModule();
    const parent = (
      await mod.service.recordStep(ADMIN, {
        correlationKey: "custom:gate-parent",
        projectId: PROJECT_ID,
        toState: "request",
        direction: "up",
        summary: "门禁父单",
        idempotencyKey: "gate-1",
      })
    ).item;
    const input = { kind: "query", title: "t", summary: "s", idempotencyKey: "g" } as const;

    await expect(mod.service.createSubitem(OUTSIDER, parent.id, input)).rejects.toMatchObject({
      status: 404,
      code: "stalker_item_not_found",
    } satisfies Partial<StalkerError>);
    await expect(mod.service.createSubitem(OUTSIDER, randomUUID(), input)).rejects.toMatchObject({
      status: 404,
    });

    // 提单人只能看、不能派生：借反馈事件造一张 submitterId 指向 SUBMITTER 的单
    const fbId = randomUUID();
    await eventLog.emit({
      type: "feedback.item.created",
      source: "feedback",
      subject: fbId,
      payload: { itemId: fbId, projectId: PROJECT_ID, type: "idea", actorId: SUBMITTER.id },
      occurredAt: new Date(nowMs).toISOString(),
    });
    const fbItem = (await mod.service.listItems(PROJ_ADMIN, { projectId: PROJECT_ID })).items.find(
      (i) => i.feedbackItemId === fbId,
    )!;
    await expect(mod.service.createSubitem(SUBMITTER, fbItem.id, input)).rejects.toMatchObject({
      status: 403,
      code: "stalker_forbidden",
    } satisfies Partial<StalkerError>);

    await mod.service.recordStep(ADMIN, {
      correlationKey: "custom:gate-parent",
      toState: "declare",
      direction: "down",
      summary: "封存",
      idempotencyKey: "gate-close",
    });
    await expect(mod.service.createSubitem(ADMIN, parent.id, input)).rejects.toMatchObject({
      status: 409,
      code: "stalker_already_terminal",
    } satisfies Partial<StalkerError>);
  });
});

describe("modules/stalker 道义违约二分与岗位接球死线", () => {
  it("未立约超期锁 unaccepted_timeout 并计入顶层计数；overdue 事件携带 breachKind", async () => {
    const mod = makeModule();
    const opened = await mod.service.recordStep(PROJ_ADMIN, {
      correlationKey: "custom:unaccepted",
      projectId: PROJECT_ID,
      toState: "directive",
      direction: "down",
      deadlineAt: new Date(nowMs + 60_000).toISOString(),
      summary: "下达指令，1 分钟内接单",
      idempotencyKey: "unacc-1",
    });
    expect(opened.item).toMatchObject({ hasPledged: false, breachKind: null });

    nowMs += 120_000;
    await mod.service.scanOverdueNow();
    const breached = (await mod.service.getItem(PROJ_ADMIN, opened.item.id))!.item;
    expect(breached).toMatchObject({ matrixState: "expired", breachKind: "unaccepted_timeout" });

    const overdue = (await eventsOfType("stalker.item.overdue")).find(
      (e) => e.itemId === opened.item.id,
    );
    expect(overdue?.breachKind).toBe("unaccepted_timeout");

    const report = await mod.service.getMarkovMetrics(PROJ_ADMIN, { projectId: PROJECT_ID });
    expect(report.unacceptedTimeoutCount).toBeGreaterThanOrEqual(1);
    expect(Object.keys(report).sort()).toEqual([
      "metrics",
      "pledgeBreachCount",
      "unacceptedTimeoutCount",
    ]);
    // 看不到任何工程的调用方：计数为 0，不泄露别人的违约
    const outsider = await mod.service.getMarkovMetrics(OUTSIDER, {});
    expect(outsider).toMatchObject({ unacceptedTimeoutCount: 0, pledgeBreachCount: 0 });
  });

  it("组织拓扑派单：入队占位死线被岗位死线替换、球归目标岗位；派单先到也只开一张卷", async () => {
    const mod = makeModule();
    const occurredAt = new Date(nowMs).toISOString();
    const slaDeadline = new Date(nowMs + 2 * 60 * 60_000).toISOString();
    const dispatched = (taskId: string, deduplicated = false) => ({
      type: "agent-topology.task.dispatched",
      source: "agent-topology",
      subject: taskId,
      payload: {
        taskId,
        projectId: PROJECT_ID,
        toNodeId: "func:triage",
        deadlineAt: slaDeadline,
        deduplicated,
        title: "派单",
      },
      occurredAt,
    });
    const enqueued = (taskId: string) => ({
      type: "queue.task.enqueued",
      source: "queue",
      subject: taskId,
      payload: { taskId, projectId: PROJECT_ID, attempt: 1, source: "agent-topology" },
      occurredAt,
    });

    const t1 = randomUUID();
    await eventLog.emit(enqueued(t1));
    await eventLog.emit(dispatched(t1));
    const t2 = randomUUID();
    await eventLog.emit(dispatched(t2));
    await eventLog.emit(enqueued(t2));
    await mod.service.syncNow();

    const items = (await mod.service.listItems(PROJ_ADMIN, { projectId: PROJECT_ID })).items;
    for (const taskId of [t1, t2]) {
      const rows = items.filter((i) => i.taskId === taskId);
      expect(rows, taskId).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        matrixState: "directive",
        ballKind: "agent_role",
        ballTargetId: "func:triage",
        executionStage: "queued",
        deadlineAt: slaDeadline,
      });
    }
  });
});
