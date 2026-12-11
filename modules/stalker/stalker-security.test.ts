import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { createEventLog, type EventLog } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  StalkerError,
  computeSandboxTaskTag,
  createStalkerModule,
  type StalkerCaller,
} from "./index.ts";

/**
 * modules/stalker 安全与边界回归单测（2026-12-11 T-0120 审查 #247）：
 * 1. 显式 API idempotencyKey 与自动投射（ev:*）/ 超期扫描（overdue:*）命名空间彻底隔离，
 *    禁止跨工程 IDOR 重放窃取，禁止抢注 ev:<未来ID> 毒化后续真实 EventLog 投射；
 * 2. 非系统管理员省略 projectId 新建步进回 403 stalker_forbidden；
 * 3. 意见连续第 3 次 feedback.item.questioned（queryStreak >= 2）经 Qu -> Op -> Dr 两步合法升格（守住 A[Qu,Dr]=0）；
 * 4. kuma_outage 超期进入 expired 后收到 sessions.sandbox.merged 经 Ex -> Dr -> Pl -> Rp 进入待七步发版态并保留 breachedAt。
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../apps/api/drizzle", import.meta.url));

let dbHandle: DatabaseHandle;
let eventLog: EventLog;

const ADMIN_CALLER: StalkerCaller = {
  id: "90000000-0000-4000-8000-000000000001",
  isAdmin: true,
  groupIds: [],
};
const PROJ_A_ADMIN: StalkerCaller = {
  id: "90000000-0000-4000-8000-000000000002",
  isAdmin: false,
  groupIds: [],
};
const PROJ_B_EDITOR: StalkerCaller = {
  id: "90000000-0000-4000-8000-000000000003",
  isAdmin: false,
  groupIds: [],
};
const VIEWER_CALLER: StalkerCaller = {
  id: "90000000-0000-4000-8000-000000000004",
  isAdmin: false,
  groupIds: [],
};
const PROJ_A = "80000000-0000-4000-8000-00000000000a";
const PROJ_B = "80000000-0000-4000-8000-00000000000b";

beforeAll(async () => {
  dbHandle = await createDatabase({});
  await runMigrations(dbHandle, MIGRATIONS_DIR);
  eventLog = createEventLog({ db: dbHandle.db });
}, 30_000);

afterAll(async () => {
  await dbHandle.close();
});

describe("modules/stalker 审查 #247 安全与矩阵守卫回归", () => {
  it("idempotencyKey 隔离：禁止通过 ev:<id> 跨工程窃取他项，禁止抢注 ev:<未来ID> 毒化真实事件投射", async () => {
    let nowMs = Date.parse("2026-12-11T01:00:00.000Z");
    const mod = createStalkerModule({
      db: dbHandle.db,
      eventLog,
      canEditProject: async (caller, pid) =>
        (caller.id === PROJ_A_ADMIN.id && pid === PROJ_A) ||
        (caller.id === PROJ_B_EDITOR.id && pid === PROJ_B),
      listEditableProjectIds: async (caller) =>
        caller.id === PROJ_A_ADMIN.id ? [PROJ_A] : caller.id === PROJ_B_EDITOR.id ? [PROJ_B] : [],
      isProjectAdmin: async (pid, uid) => pid === PROJ_A && uid === PROJ_A_ADMIN.id,
      now: () => new Date(nowMs),
    });

    // 工程 A 产生真实意见事件（内部步进键为 ev:<secretEv.id>）
    const secretFbId = randomUUID();
    const secretEv = await eventLog.emit({
      type: "feedback.item.created",
      source: "feedback",
      subject: secretFbId,
      payload: { itemId: secretFbId, projectId: PROJ_A, type: "bug", actorId: PROJ_A_ADMIN.id },
      occurredAt: new Date(nowMs).toISOString(),
    });
    await mod.service.syncNow();

    // 工程 B 协作者传入伪造 correlationKey + idempotencyKey = `ev:${secretEv.id}` 探测，绝不返回工程 A 的记录
    const probe = await mod.service.recordStep(PROJ_B_EDITOR, {
      correlationKey: "custom:proj-b-probe",
      projectId: PROJ_B,
      toState: "opinion",
      direction: "peer",
      summary: "跨工程幂等键探测",
      idempotencyKey: `ev:${String(secretEv.id)}`,
    });
    expect(probe.deduplicated).toBe(false);
    expect(probe.item.projectId).toBe(PROJ_B);
    expect(probe.item.feedbackItemId).toBeNull();
    expect(probe.item.correlationKey).toBe("custom:proj-b-probe");

    // 同一 correlationKey + 同一 idempotencyKey 正常幂等重放回 deduplicated: true
    const genuineReplay = await mod.service.recordStep(PROJ_B_EDITOR, {
      correlationKey: "custom:proj-b-probe",
      projectId: PROJ_B,
      toState: "opinion",
      direction: "peer",
      summary: "跨工程幂等键探测",
      idempotencyKey: `ev:${String(secretEv.id)}`,
    });
    expect(genuineReplay.deduplicated).toBe(true);
    expect(genuineReplay.item.id).toBe(probe.item.id);

    // 抢先猜测并写入未来事件 ID（当前最新事件为 probe 触发的 stalker.item.stepped，抢注后面连续 5 个 ev:<id>）
    for (let offset = 1; offset <= 5; offset++) {
      await mod.service.recordStep(PROJ_B_EDITOR, {
        correlationKey: `custom:poison-${String(offset)}`,
        projectId: PROJ_B,
        toState: "opinion",
        direction: "peer",
        summary: "试图抢注未来 ev 键",
        idempotencyKey: `ev:${String(secretEv.id + offset)}`,
      });
    }

    // 随后工程 A 到达新的真实 EventLog 事件（其 ev:<id> 必然落在上述或后续区间；再精确抢注紧邻下一条 id）
    const markerEv = await eventLog.emit({
      type: "stalker.item.stepped",
      source: "stalker",
      payload: {},
      occurredAt: new Date(nowMs).toISOString(),
    });
    // 已知下一条业务事件必为 markerEv.id + 2（因 recordStep 自身还会写 1 条 stalker.item.stepped 为 +1）
    await mod.service.recordStep(PROJ_B_EDITOR, {
      correlationKey: "custom:exact-next-poison",
      projectId: PROJ_B,
      toState: "opinion",
      direction: "peer",
      summary: "精确瞄准下一条真实事件 ID",
      idempotencyKey: `ev:${String(markerEv.id + 2)}`,
    });

    const targetFbId = randomUUID();
    const realTargetEv = await eventLog.emit({
      type: "feedback.item.created",
      source: "feedback",
      subject: targetFbId,
      payload: { itemId: targetFbId, projectId: PROJ_A, type: "idea", actorId: PROJ_A_ADMIN.id },
      occurredAt: new Date(nowMs).toISOString(),
    });
    expect(realTargetEv.id).toBe(markerEv.id + 2);

    const projAItems = await mod.service.listItems(PROJ_A_ADMIN, { projectId: PROJ_A });
    expect(projAItems.items.some((i) => i.feedbackItemId === targetFbId)).toBe(true);
  });

  it("非系统管理员省略 projectId 新建步进回 403；系统管理员允许建全局 projectId: null 项", async () => {
    const mod = createStalkerModule({
      db: dbHandle.db,
      eventLog,
      canEditProject: async (caller, pid) => caller.id === PROJ_A_ADMIN.id && pid === PROJ_A,
      listEditableProjectIds: async (caller) => (caller.id === PROJ_A_ADMIN.id ? [PROJ_A] : []),
      isProjectAdmin: async (pid, uid) => pid === PROJ_A && uid === PROJ_A_ADMIN.id,
    });

    for (const nonAdmin of [VIEWER_CALLER, PROJ_A_ADMIN]) {
      await expect(
        mod.service.recordStep(nonAdmin, {
          correlationKey: `custom:no-proj-${nonAdmin.id}`,
          toState: "opinion",
          direction: "peer",
          summary: "省略 projectId 越权注入",
          idempotencyKey: `no-proj-${nonAdmin.id}`,
        }),
      ).rejects.toMatchObject({
        status: 403,
        code: "stalker_forbidden",
      } satisfies Partial<StalkerError>);
    }

    const adminGlobal = await mod.service.recordStep(ADMIN_CALLER, {
      correlationKey: "custom:global-gov-1",
      toState: "opinion",
      direction: "peer",
      summary: "系统管理员登记全局治理跟进",
      idempotencyKey: "admin-global-1",
    });
    expect(adminGlobal.item.projectId).toBeNull();
  });

  it("连续 3 次 feedback.item.questioned 经 Qu -> Op -> Dr 合法升格；超期 kuma_outage 合入经 Ex -> Dr -> Pl -> Rp 待发版", async () => {
    let nowMs = Date.parse("2026-12-11T03:00:00.000Z");
    const mod = createStalkerModule({
      db: dbHandle.db,
      eventLog,
      canEditProject: async () => true,
      listEditableProjectIds: async () => [PROJ_A],
      isProjectAdmin: async () => true,
      now: () => new Date(nowMs),
    });

    const fbId = randomUUID();
    await eventLog.emit({
      type: "feedback.item.created",
      source: "feedback",
      subject: fbId,
      payload: { itemId: fbId, projectId: PROJ_A, type: "bug", actorId: VIEWER_CALLER.id },
      occurredAt: new Date(nowMs).toISOString(),
    });
    for (let q = 1; q <= 3; q++) {
      nowMs += 1_000;
      await eventLog.emit({
        type: "feedback.item.questioned",
        source: "feedback",
        subject: fbId,
        payload: { itemId: fbId, projectId: PROJ_A, actorId: ADMIN_CALLER.id },
        occurredAt: new Date(nowMs).toISOString(),
      });
    }

    const items = await mod.service.listItems(PROJ_A_ADMIN, { projectId: PROJ_A });
    const fbItem = items.items.find((i) => i.feedbackItemId === fbId)!;
    expect(fbItem.matrixState).toBe("directive");
    expect(fbItem.ballKind).toBe("system_admin");
    expect(fbItem.queryStreak).toBe(0);
    const fbDetail = await mod.service.getItem(PROJ_A_ADMIN, fbItem.id);
    expect(fbDetail?.steps.map((s) => s.toState)).toEqual([
      "opinion",
      "query",
      "query",
      "opinion",
      "directive",
    ]);

    // Kuma 掉线 → cybernetics 入队 → 建沙盒 → 超期进入 expired → 沙盒合入 → Ex -> Dr -> Pl -> Rp（保留 breachedAt）
    const kumaKey = "kuma:service:node-x:expired-merge";
    const kumaTaskId = randomUUID();
    const kumaTag = computeSandboxTaskTag(kumaTaskId, 1);
    const sandboxId = randomUUID();
    await eventLog.emit({
      type: "literature.telemetry.ingested",
      source: "literature",
      payload: {
        correlationKey: kumaKey,
        kind: "kuma.service.down",
        projectId: PROJ_A,
        projectSlug: "crm-a",
        hostNode: "node-x",
        title: "超期后合入验证",
      },
      occurredAt: new Date(nowMs).toISOString(),
    });
    const openedKuma = (
      await mod.service.listItems(PROJ_A_ADMIN, { projectId: PROJ_A })
    ).items.find((i) => i.correlationKey === kumaKey)!;
    await eventLog.emit({
      type: "queue.task.enqueued",
      source: "queue",
      subject: kumaTaskId,
      payload: {
        taskId: kumaTaskId,
        projectId: PROJ_A,
        priority: "high",
        attempt: 1,
        source: "cybernetics",
        dedupeKey: `cyber-kuma:${kumaKey}`,
      },
      occurredAt: new Date(nowMs).toISOString(),
    });
    await eventLog.emit({
      type: "sessions.sandbox.created",
      source: "sessions",
      subject: sandboxId,
      payload: {
        sandboxId,
        projectId: PROJ_A,
        task: kumaTag,
        branch: `sb/${kumaTag}`,
        baseCommit: "c".repeat(40),
      },
      occurredAt: new Date(nowMs).toISOString(),
    });
    // 推进 35 分钟越过 30 分钟沙盒死线，触发 clock 超期扫描
    nowMs += 35 * 60_000;
    await mod.service.scanOverdueNow();

    await eventLog.emit({
      type: "sessions.sandbox.merged",
      source: "sessions",
      subject: sandboxId,
      payload: { sandboxId, projectId: PROJ_A, task: kumaTag },
      occurredAt: new Date(nowMs).toISOString(),
    });
    const afterMerge = await mod.service.getItem(PROJ_A_ADMIN, openedKuma.id);
    expect(afterMerge?.item.matrixState).toBe("report");
    expect(afterMerge?.item.ballKind).toBe("project_admin");
    expect(afterMerge?.item.breachedAt).not.toBeNull();
  });
});
