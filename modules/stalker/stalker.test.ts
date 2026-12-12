import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { createEventLog, type EventLog } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  StalkerError,
  computeSandboxTaskTag,
  createStalkerModule,
  stalkerContract,
  type StalkerCaller,
} from "./index.ts";

/**
 * modules/stalker 单元测试（2026-12-10 T-0120，设计 3A §3）：
 * 仅经 ./index.ts 唯一出口在内存 PGlite 上验证静态路径顺序、EventLog 游标 8×8 矩阵归并、
 * Dc 封存新周期子卷、A[Qu,Dr]=0 / A[Pl,Pl]=0 守卫、死线 CAS 吹哨与吸收马尔可夫指标。
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../apps/api/drizzle", import.meta.url));

let dbHandle: DatabaseHandle;
let eventLog: EventLog;

const ADMIN_CALLER: StalkerCaller = {
  id: "10000000-0000-4000-8000-000000000001",
  isAdmin: true,
  groupIds: [],
};
const PROJ_ADMIN_CALLER: StalkerCaller = {
  id: "10000000-0000-4000-8000-000000000002",
  isAdmin: false,
  groupIds: [],
};
const EDITOR_CALLER: StalkerCaller = {
  id: "10000000-0000-4000-8000-000000000003",
  isAdmin: false,
  groupIds: [],
};
const SUBMITTER_ID = "10000000-0000-4000-8000-000000000004";
const PROJECT_ID = "20000000-0000-4000-8000-000000000001";

beforeAll(async () => {
  dbHandle = await createDatabase({});
  await runMigrations(dbHandle, MIGRATIONS_DIR);
  eventLog = createEventLog({ db: dbHandle.db });
}, 30_000);

afterAll(async () => {
  await dbHandle.close();
});

describe("modules/stalker 球权计分牌与死线吹哨人", () => {
  it("静态路由 my-ball / overdue / metrics / steps / items 与子单派生全部排在 /items/{itemId} 之前", () => {
    const routePaths = stalkerContract.routes.map((r) => r.route.path);
    const paramIdx = routePaths.indexOf("/api/v1/stalker/items/{itemId}");
    expect(paramIdx).toBe(routePaths.length - 1);
    expect(routePaths.slice(0, paramIdx)).toEqual([
      "/api/v1/stalker/my-ball",
      "/api/v1/stalker/overdue",
      "/api/v1/stalker/metrics",
      "/api/v1/stalker/steps",
      "/api/v1/stalker/items",
      "/api/v1/stalker/items/{itemId}/subitems",
    ]);
  });

  it("归并意见→队列→沙盒→6键回执（Rq/Qu 续跑守住 A[Qu,Dr]=0 & A[Pl,Pl]=0）→退回开新周期子卷守住 Dc 封存", async () => {
    let nowMs = Date.parse("2026-12-10T10:00:00.000Z");
    const mod = createStalkerModule({
      db: dbHandle.db,
      eventLog,
      canEditProject: async (_caller, pid) => pid === PROJECT_ID,
      listEditableProjectIds: async () => [PROJECT_ID],
      isProjectAdmin: async (pid, uid) => pid === PROJECT_ID && uid === PROJ_ADMIN_CALLER.id,
      listAdministeredProjectIds: async () => [],
      now: () => new Date(nowMs),
    });

    const fbId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const sandboxId = randomUUID();
    const tag = computeSandboxTaskTag(taskId, 1);

    await eventLog.emit({
      type: "feedback.item.created",
      source: "feedback",
      subject: fbId,
      payload: { itemId: fbId, projectId: PROJECT_ID, type: "bug", actorId: SUBMITTER_ID },
      occurredAt: new Date(nowMs).toISOString(),
    });
    const adminBalls = await mod.service.listMyBall(ADMIN_CALLER, {});
    expect(
      adminBalls.items.some((i) => i.feedbackItemId === fbId && i.matrixState === "opinion"),
    ).toBe(true);

    nowMs += 1_000;
    await eventLog.emit({
      type: "feedback.item.accepted",
      source: "feedback",
      subject: fbId,
      payload: { itemId: fbId, projectId: PROJECT_ID, taskId, actorId: ADMIN_CALLER.id },
      occurredAt: new Date(nowMs).toISOString(),
    });
    await eventLog.emit({
      type: "queue.task.enqueued",
      source: "queue",
      subject: taskId,
      payload: {
        taskId,
        projectId: PROJECT_ID,
        priority: "normal",
        attempt: 1,
        source: "feedback",
        dedupeKey: `feedback:${fbId}`,
      },
      occurredAt: new Date(nowMs).toISOString(),
    });
    // 主干时序：先 session.created，后 sandbox.created，按 sandbox_task_tag 归并同项零重复行
    await eventLog.emit({
      type: "sessions.session.created",
      source: "sessions",
      subject: sessionId,
      payload: { sessionId, projectId: PROJECT_ID, kind: "sandbox", name: tag },
      occurredAt: new Date(nowMs).toISOString(),
    });
    await eventLog.emit({
      type: "sessions.sandbox.created",
      source: "sessions",
      subject: sandboxId,
      payload: {
        sandboxId,
        projectId: PROJECT_ID,
        task: tag,
        branch: `sb/${tag}`,
        baseCommit: "a".repeat(40),
      },
      occurredAt: new Date(nowMs).toISOString(),
    });
    await eventLog.emit({
      type: "sessions.session.started",
      source: "sessions",
      subject: sessionId,
      payload: { sessionId, projectId: PROJECT_ID, kind: "sandbox", cause: "queue" },
      occurredAt: new Date(nowMs).toISOString(),
    });

    const itemsAfterStart = await mod.service.listItems(PROJ_ADMIN_CALLER, {
      projectId: PROJECT_ID,
    });
    const tracked = itemsAfterStart.items.find((i) => i.feedbackItemId === fbId);
    expect(tracked).toBeDefined();
    expect(itemsAfterStart.items.filter((i) => i.taskId === taskId)).toHaveLength(1);
    expect(tracked?.sessionId).toBe(sessionId);
    expect(tracked?.sandboxId).toBe(sandboxId);
    expect(tracked?.matrixState).toBe("pledge");
    const firstDeadline = tracked?.deadlineAt;

    // 紧接 queue.task.dispatched 到达已在 pledge 的项，严守 A[Pl,Pl]=0 不重刷死线
    nowMs += 5_000;
    await eventLog.emit({
      type: "queue.task.dispatched",
      source: "queue",
      subject: taskId,
      payload: { taskId, projectId: PROJECT_ID, sandboxId, attempt: 1 },
      occurredAt: new Date(nowMs).toISOString(),
    });
    const afterDispatch = await mod.service.getItem(PROJ_ADMIN_CALLER, tracked!.id);
    expect(afterDispatch?.item.deadlineAt).toBe(firstDeadline);

    // 1) blocked + asksCount > 0 → Pl → Rq（球切 project_admin），续跑走 Rq → Dr → Pl
    nowMs += 2_000;
    await eventLog.emit({
      type: "sessions.receipt.recorded",
      source: "sessions",
      subject: sessionId,
      payload: {
        receiptSeq: 1,
        sessionId,
        projectId: PROJECT_ID,
        sandboxId,
        audience: "user",
        status: "blocked",
        asksCount: 2,
        emitsCount: 0,
      },
      occurredAt: new Date(nowMs).toISOString(),
    });
    const projBalls = await mod.service.listMyBall(PROJ_ADMIN_CALLER, { projectId: PROJECT_ID });
    expect(projBalls.items[0]?.matrixState).toBe("request");
    expect(projBalls.counts.myBall).toBe(1);

    nowMs += 2_000;
    await eventLog.emit({
      type: "queue.task.resumed",
      source: "queue",
      subject: taskId,
      payload: { taskId, projectId: PROJECT_ID, cause: "resume", actorId: PROJ_ADMIN_CALLER.id },
      occurredAt: new Date(nowMs).toISOString(),
    });

    // 2) blocked + asksCount === 0 → Pl → Qu，续跑走 Qu → Op → Pl（严守 A[Qu,Dr]=0）
    nowMs += 2_000;
    await eventLog.emit({
      type: "sessions.receipt.recorded",
      source: "sessions",
      subject: sessionId,
      payload: {
        receiptSeq: 2,
        sessionId,
        projectId: PROJECT_ID,
        sandboxId,
        audience: "user",
        status: "blocked",
        asksCount: 0,
        emitsCount: 0,
      },
      occurredAt: new Date(nowMs).toISOString(),
    });
    nowMs += 2_000;
    await eventLog.emit({
      type: "queue.task.resumed",
      source: "queue",
      subject: taskId,
      payload: { taskId, projectId: PROJECT_ID, cause: "message", actorId: PROJ_ADMIN_CALLER.id },
      occurredAt: new Date(nowMs).toISOString(),
    });

    const resumedDetail = await mod.service.getItem(PROJ_ADMIN_CALLER, tracked!.id);
    const transitions = resumedDetail!.steps.map((s) => `${s.fromState ?? "init"}->${s.toState}`);
    expect(transitions).toContain("request->directive");
    expect(transitions).toContain("directive->pledge");
    expect(transitions).toContain("query->opinion");
    expect(transitions).toContain("opinion->pledge");
    expect(transitions).not.toContain("query->directive");

    // 3) feedback.item.returned：封存旧卷为 Dc(rejected)，开启 parentItemId 关联新周期子卷 :r1
    nowMs += 2_000;
    await eventLog.emit({
      type: "feedback.item.returned",
      source: "feedback",
      subject: fbId,
      payload: { itemId: fbId, projectId: PROJECT_ID, taskId, cause: "failed" },
      occurredAt: new Date(nowMs).toISOString(),
    });
    const oldSealed = await mod.service.getItem(PROJ_ADMIN_CALLER, tracked!.id);
    expect(oldSealed?.item.matrixState).toBe("declare");
    expect(oldSealed?.item.isTerminal).toBe(true);
    expect(oldSealed?.item.resolution).toBe("rejected");

    const allItems = await mod.service.listItems(ADMIN_CALLER, {
      projectId: PROJECT_ID,
      activeOnly: false,
    });
    const childCycle = allItems.items.find((i) => i.parentItemId === tracked!.id);
    expect(childCycle).toBeDefined();
    expect(childCycle?.correlationKey).toBe(`feedback:${fbId}:r1`);
    expect(childCycle?.matrixState).toBe("opinion");
    expect(childCycle?.ballKind).toBe("system_admin");
  });

  it("死线扫描器触发 expired 永久锁死 breachedAt、普通 editor 禁发 down+declare、马尔可夫指标可计算", async () => {
    let nowMs = Date.parse("2026-12-10T12:00:00.000Z");
    const mod = createStalkerModule({
      db: dbHandle.db,
      eventLog,
      canEditProject: async (_caller, pid) => pid === PROJECT_ID,
      listEditableProjectIds: async () => [PROJECT_ID],
      isProjectAdmin: async (pid, uid) => pid === PROJECT_ID && uid === PROJ_ADMIN_CALLER.id,
      now: () => new Date(nowMs),
    });

    // 无改码轻案回执：自动按 Pl -> Rp -> Dc 两步过闸直结
    const diagSessionId = randomUUID();
    await eventLog.emit({
      type: "sessions.receipt.recorded",
      source: "sessions",
      subject: diagSessionId,
      payload: {
        receiptSeq: 10,
        sessionId: diagSessionId,
        projectId: PROJECT_ID,
        sandboxId: null,
        audience: "user",
        status: "done",
        asksCount: 0,
        emitsCount: 0,
      },
      occurredAt: new Date(nowMs).toISOString(),
    });
    const closedList = await mod.service.listItems(PROJ_ADMIN_CALLER, {
      projectId: PROJECT_ID,
      activeOnly: false,
    });
    const diagItem = closedList.items.find((i) => i.sessionId === diagSessionId);
    expect(diagItem?.matrixState).toBe("declare");
    expect(diagItem?.status).toBe("completed");

    // 显式登记承诺态并拨表超期
    const deadlineIso = new Date(nowMs + 60_000).toISOString();
    const opened = await mod.service.recordStep(PROJ_ADMIN_CALLER, {
      correlationKey: "custom:overdue-demo",
      title: "带死线承诺任务",
      projectId: PROJECT_ID,
      toState: "pledge",
      direction: "up",
      deadlineAt: deadlineIso,
      summary: "立约 1 分钟内交付",
      idempotencyKey: "custom-step-1",
    });
    expect(opened.item.matrixState).toBe("pledge");

    // 普通 editor 无权执行 down + declare
    await expect(
      mod.service.recordStep(EDITOR_CALLER, {
        correlationKey: "custom:overdue-demo",
        projectId: PROJECT_ID,
        toState: "declare",
        direction: "down",
        summary: "试图越权宣告",
        idempotencyKey: "custom-step-forbidden",
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "stalker_forbidden",
    } satisfies Partial<StalkerError>);

    // 拨表越过死线，触发 clock 扫描
    nowMs += 120_000;
    const expiredCount = await mod.service.scanOverdueNow();
    expect(expiredCount).toBeGreaterThanOrEqual(1);

    const overdue = await mod.service.listOverdue(PROJ_ADMIN_CALLER, { projectId: PROJECT_ID });
    const breached = overdue.items.find((i) => i.id === opened.item.id);
    expect(breached?.matrixState).toBe("expired");
    expect(breached?.breachedAt).not.toBeNull();
    const lockedBreachedAt = breached!.breachedAt;

    // 工程管理员下达救援收口 Dc，breachedAt 永久保留不擦除
    const rescued = await mod.service.recordStep(PROJ_ADMIN_CALLER, {
      correlationKey: "custom:overdue-demo",
      projectId: PROJECT_ID,
      toState: "declare",
      direction: "down",
      resolution: "completed",
      summary: "工程管理员救援核验完结",
      idempotencyKey: "custom-step-rescue",
    });
    expect(rescued.item.isTerminal).toBe(true);
    expect(rescued.item.breachedAt).toBe(lockedBreachedAt);

    // 吸收马尔可夫指标既有 Dc 也有 Ex 样本，矩阵可逆且概率合法
    const report = await mod.service.getMarkovMetrics(PROJ_ADMIN_CALLER, {
      projectId: PROJECT_ID,
    });
    // 2026-12-12 T-0135：立约后超期计入顶层 pledgeBreachCount，与内层 metrics 并列
    expect(report.pledgeBreachCount).toBeGreaterThanOrEqual(1);
    expect(rescued.item.breachKind).toBe("pledge_breach");
    expect(rescued.item.hasPledged).toBe(true);
    const metrics = report.metrics;
    expect(metrics.computable).toBe(true);
    expect(metrics.sampleSize).toBeGreaterThan(0);
    expect(metrics.expectedStepsByState?.pledge).toBeGreaterThan(0);
    const plAbs = metrics.absorptionByState?.pledge;
    expect(plAbs).toBeDefined();
    expect((plAbs?.declareProbability ?? 0) + (plAbs?.expiredProbability ?? 0)).toBeCloseTo(1, 5);
  });
});
