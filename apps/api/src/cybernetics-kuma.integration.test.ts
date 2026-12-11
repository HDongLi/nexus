import type { DatabaseHandle } from "@nexus/db";
import { createGitRunner } from "@nexus/projects";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeApp, type Composed } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import { APP_ROOT, DEPLOY, PROFILE, SERVERS } from "./testing/deploy-endpoints.ts";
import { call, clock, createTestDatabase, loginAs, memoryLog, seedUser } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import { waitReceipts, waitTaskRunning } from "./testing/queue-dispatch.ts";
import {
  queueTimers,
  statusOf,
  taskCount,
  taskRow,
  type QueueStage,
} from "./testing/queue-stage.ts";
import {
  sandboxRowOf,
  startReceiptBridge,
  taskAssistants,
  type ReceiptBridge,
} from "./testing/queue.ts";
import { bareMain, createHarness } from "./testing/sandboxes.ts";
import { withThreeWave3Faces } from "./testing/wave3-stage.ts";

/**
 * Kuma 生产掉线自动排障、保活沙盒阻断裸发 Prod 与三道防循环硬熔断集成测试
 * （2026-12-10 T-0121，设计 3B §4.1、§4.2、§6.2）。
 */

const PASS = "cyber-kuma-pass-1234";
const HEAVY = 120_000;

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let receiptBridge: ReceiptBridge;
let activeComposed: Composed | undefined;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  receiptBridge = await startReceiptBridge(() => activeComposed!.app);
}, 30_000);

afterAll(async () => {
  await receiptBridge?.close();
  await roots?.removeAll();
  await database?.close();
});

describe("部署面边界：prod 面屏蔽全部 /api/v1/cybernetics/* 且零后台定时器", () => {
  it("all 与 dev 面正常响应控制芯核路由，prod 面全部 8 条路由回 404 not_found 且零挂起定时器", async () => {
    const root = await roots.fresh();
    await withThreeWave3Faces(
      database.db,
      root,
      "cyb-iso-admin",
      async ({ allM, devM, prodM, cookie }) => {
        expect(prodM.timers.pendingCount()).toBe(0);
        for (const m of [allM, devM]) {
          expect((await call(m.composed.app, "/api/v1/cybernetics/rules", { cookie })).status).toBe(
            200,
          );
        }
        const id = randomUUID();
        const proposal = {
          targetNode: "local",
          capability: "text",
          providerId: null,
          model: "m1",
          summary: "s",
        };
        const probes: ReadonlyArray<readonly [string, string, Record<string, unknown>?]> = [
          ["GET", "/api/v1/cybernetics/rules"],
          ["GET", "/api/v1/cybernetics/rules/kuma-host-offline-alert/versions"],
          ["PATCH", "/api/v1/cybernetics/rules/kuma-host-offline-alert", { cooldownSeconds: 600 }],
          ["GET", "/api/v1/cybernetics/evaluations"],
          ["GET", "/api/v1/cybernetics/approvals"],
          ["POST", "/api/v1/cybernetics/route-proposals", proposal],
          ["POST", `/api/v1/cybernetics/approvals/${id}/approve`, {}],
          ["POST", `/api/v1/cybernetics/approvals/${id}/reject`, {}],
        ];
        for (const [method, path, body] of probes) {
          const res = await call(prodM.composed.app, path, {
            method,
            cookie,
            ...(body === undefined ? {} : { body }),
          });
          expect(res.status, `prod ${method} ${path}`).toBe(404);
          expect(res.error?.code).toBe("not_found");
        }
      },
    );
  });
});

describe("Kuma 整机离线不派码 + 单服务掉线自动派沙盒 + 保活防自动发版 + 三道熔断 + 恢复结案", () => {
  it(
    "全链路覆盖整机仅告警、单服务零审批入队、假助手提交候选修复交 blocked+asks 保活沙盒零裸发 Prod、三道熔断与恢复落锤 declare",
    async () => {
      const root = await roots.fresh();
      const clk = clock(new Date("2026-12-10T14:00:00.000Z"));
      const timers = queueTimers(clk);
      const tm = { timers };
      const composed = await composeApp({
        db: database.db,
        log: memoryLog().log,
        version: "9.9.9",
        runtime: "vtest",
        passwordMinLength: 8,
        projectsRoot: join(root, "projects"),
        dataDir: join(root, "data"),
        projectDocsRoot: join(root, "docs"),
        projects: { git: createGitRunner() },
        seedAssistants: taskAssistants(),
        apiBase: receiptBridge.base,
        serversExecutor: "fake",
        queue: { timers, tuning: { readyWaitMs: 6_000, readyPollMs: 40 } },
        servers: tm,
        deploy: tm,
        inspection: tm,
        projectDocs: tm,
        previewRelay: tm,
        stalker: tm,
        literature: tm,
        cybernetics: tm,
        aiGateway: tm,
        now: clk.now,
        faceMode: "all",
      });
      activeComposed = composed;
      timers.fire();
      await composed.queue.dispatcher.whenIdle();

      try {
        await seedUser(database.db, { username: "kuma-chief", password: PASS, isAdmin: true });
        const alice = await seedUser(database.db, { username: "kuma-alice", password: PASS });
        const chiefCookie = (await loginAs(composed.app, "kuma-chief", PASS)).cookie;
        const aliceCookie = (await loginAs(composed.app, "kuma-alice", PASS)).cookie;
        const getBody = async <T>(path: string, cookie: string) =>
          (await call(composed.app, path, { cookie })).body as T;

        // 1. 新建真实 Git 裸仓工程 kuma-crm，设 alice 为工程管理员，并绑定开启 autoRelease: true 的生产服务器
        const projRes = await call(composed.app, "/api/v1/projects", {
          method: "POST",
          cookie: chiefCookie,
          body: { slug: "kuma-crm", displayName: "客户关系服务" },
        });
        const projId = (projRes.body as { project: { id: string } }).project.id;
        await call(composed.app, `/api/v1/projects/${projId}/admins`, {
          method: "PUT",
          cookie: chiefCookie,
          body: { userIds: [alice.id] },
        });
        const srvRes = await call(composed.app, SERVERS.list, {
          method: "POST",
          cookie: chiefCookie,
          body: { name: "prod-srv-1" },
        });
        const serverId = (srvRes.body as { server: { id: string } }).server.id;
        await call(composed.app, SERVERS.settings(serverId), {
          method: "PUT",
          cookie: chiefCookie,
          body: { ...PROFILE, appRoot: APP_ROOT },
        });
        const bindRes = await call(composed.app, DEPLOY.bindings, {
          method: "POST",
          cookie: chiefCookie,
          body: { projectId: projId, serverId },
        });
        const bindingId = (bindRes.body as { binding: { id: string } }).binding.id;
        expect(
          (
            await call(composed.app, DEPLOY.binding(bindingId), {
              method: "PATCH",
              cookie: chiefCookie,
              body: { autoRelease: true },
            })
          ).status,
        ).toBe(200);

        const harness = createHarness(
          database.db,
          composed as unknown as QueueStage["app"],
          join(root, "projects"),
        );
        const initialMainHead = await bareMain(harness, projId);

        // 2. 签发 R223 kuma-bridge Bearer 令牌
        const tokRes = await call(composed.app, "/api/v1/literature/tokens", {
          method: "POST",
          cookie: chiefCookie,
          body: { source: "kuma-bridge", name: "dev-kuma-monitor" },
        });
        const headers = {
          host: "127.0.0.1:4261",
          authorization: `Bearer ${(tokRes.body as { secret: string }).secret}`,
          "content-type": "application/json",
        };
        const pushEvent = async (payload: Record<string, unknown>) => {
          const r = await composed.app.request("/api/event", {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
          });
          expect(r.status).toBe(201);
          await composed.stalker.service.syncNow();
          await composed.cybernetics.service.syncNow();
          await composed.stalker.service.syncNow();
          await composed.literature.service.syncNow();
          return (await r.json()) as { caseId: string; caseKey: string };
        };
        const getEvals = async (caseKey: string) =>
          (
            await getBody<{ evaluations: Array<{ verdict: string; taskId: string | null }> }>(
              `/api/v1/cybernetics/evaluations?caseKey=${caseKey}`,
              chiefCookie,
            )
          ).evaluations;

        // 3. 整机离线 kuma.host.down → 仅记 alert_only，球在 system_admin，队列新增任务数为 0
        const tasksBeforeHostDown = await taskCount(database.db);
        await pushEvent({
          externalId: "kuma-host-down:prod-alpha:1000",
          kind: "kuma.host.down",
          severity: "critical",
          hostNode: "prod-alpha",
          correlationKey: "kuma:host:prod-alpha",
          title: "生产服务器「华东一区」连接中断",
          summary: "连续 2 次无法连接该生产服务器本机监控端点",
        });
        expect(await taskCount(database.db)).toBe(tasksBeforeHostDown);
        expect((await getEvals("kuma:host:prod-alpha"))[0]).toMatchObject({
          verdict: "alert_only",
          taskId: null,
        });
        const chiefBalls = await getBody<{
          items: Array<{ correlationKey: string; ballKind: string }>;
        }>("/api/v1/stalker/my-ball", chiefCookie);
        expect(
          chiefBalls.items.find((i) => i.correlationKey === "kuma:host:prod-alpha")?.ballKind,
        ).toBe("system_admin");

        // 4. 单服务掉线 kuma.service.down → 零审批入队唤醒假助手沙盒（FAKE_COMMIT + FAKE_BLOCKED + FAKE_ASK）
        const svcKey = "kuma:service:prod-alpha:kuma-crm";
        const { caseId: svcCaseId } = await pushEvent({
          externalId: "kuma-svc-down:prod-alpha:kuma-crm:2000",
          kind: "kuma.service.down",
          severity: "critical",
          hostNode: "prod-alpha",
          projectSlug: "kuma-crm",
          correlationKey: svcKey,
          title: "生产节点 prod-alpha 上的服务「客户关系服务」连续两次探测无响应",
          summary: "HTTP 502 网关错误 FAKE_COMMIT FAKE_BLOCKED FAKE_ASK",
        });
        const svcEvals1 = await getEvals(svcKey);
        expect(svcEvals1[0]?.verdict).toBe("auto_executed");
        const diagTaskId = svcEvals1[0]!.taskId!;
        expect(await taskRow(database.db, diagTaskId)).toMatchObject({
          project_id: projId,
          source: "cybernetics",
          priority: "high",
        });

        const stageAdapter: QueueStage = {
          app: composed as unknown as QueueStage["app"],
          h: harness,
          harnessDb: () => database.db,
          clock: clk,
          timers,
          tick: () => composed.queue.dispatcher.runTick(),
          async fire() {
            timers.fire();
            await composed.queue.dispatcher.whenIdle();
          },
          stop: async () => undefined,
        };
        await stageAdapter.tick();
        const sandboxId = (await waitTaskRunning(stageAdapter, diagTaskId)).sandbox_id!;
        const sbBefore = await sandboxRowOf(database.db, sandboxId);
        await waitReceipts(stageAdapter, sbBefore!.session_id, 1);
        await stageAdapter.tick();
        await composed.stalker.service.syncNow();
        await composed.literature.service.syncNow();

        // 关键安全断言：队列停在 waiting 保活沙盒、主线零变动、零触发 autoRelease 裸发 Prod！
        expect(await statusOf(database.db, diagTaskId)).toBe("waiting");
        const sbWaiting = await sandboxRowOf(database.db, sandboxId);
        expect(sbWaiting?.merged_at).toBeNull();
        expect(sbWaiting?.discarded_at).toBeNull();
        expect(await bareMain(harness, projId)).toBe(initialMainHead);
        const relRows = await database.db.execute(
          sql`select count(*)::int as c from deploy_releases where binding_id = ${bindingId}`,
        );
        expect((relRows.rows[0] as { c: number }).c).toBe(0);

        const aliceBalls = await getBody<{
          items: Array<{ correlationKey: string; matrixState: string; ballKind: string }>;
        }>(`/api/v1/stalker/my-ball?projectId=${projId}`, aliceCookie);
        expect(aliceBalls.items.find((i) => i.correlationKey === svcKey)).toMatchObject({
          matrixState: "request",
          ballKind: "project_admin",
        });

        // 5. 三道防循环硬熔断依次拦截重复风暴：冷却窗 → 在途互斥（taskFactsOf 识别 waiting）→ 跳数上限
        const totalTasksAfterFirst = await taskCount(database.db);
        const svcDown = {
          kind: "kuma.service.down",
          severity: "critical",
          hostNode: "prod-alpha",
          projectSlug: "kuma-crm",
          correlationKey: svcKey,
        };
        clk.tick(5 * 60_000);
        await pushEvent({ ...svcDown, externalId: "kuma-2300", title: "服务无响应（冷却内）" });
        clk.tick(31 * 60_000);
        await pushEvent({ ...svcDown, externalId: "kuma-4100", title: "服务无响应（冷却后在途）" });
        await pushEvent({
          ...svcDown,
          externalId: "kuma-4200",
          title: "递归派生测试信号",
          attributes: { causalHop: 3 },
        });
        expect(await taskCount(database.db)).toBe(totalTasksAfterFirst);
        expect((await getEvals(svcKey)).map((e) => e.verdict).reverse()).toEqual([
          "auto_executed",
          "breaker_cooldown",
          "breaker_in_flight",
          "breaker_hop_limit",
        ]);

        // 6. 工程管理员 alice 合入沙盒 + Kuma 恢复绿灯 → Stalker 自动落锤 declare (completed) 结案
        const mergeRes = await call(
          composed.app,
          `/api/v1/projects/${projId}/sandboxes/${sandboxId}/merge`,
          { method: "POST", cookie: aliceCookie },
        );
        expect(mergeRes.status).toBe(200);
        await stageAdapter.tick();
        expect(await bareMain(harness, projId)).not.toBe(initialMainHead);
        expect(await statusOf(database.db, diagTaskId)).toBe("done");
        await composed.stalker.service.syncNow();

        await pushEvent({
          externalId: "kuma-recovered:kuma:service:prod-alpha:kuma-crm:2000",
          kind: "kuma.service.recovered",
          severity: "info",
          hostNode: "prod-alpha",
          projectSlug: "kuma-crm",
          correlationKey: svcKey,
          title: "生产节点 prod-alpha 服务「客户关系服务」已恢复正常（持续 36 分 10 秒）",
          attributes: { durationSeconds: 2170 },
        });

        const stalkerList = await getBody<{
          items: Array<{
            correlationKey: string;
            matrixState: string;
            status: string;
            isTerminal: boolean;
          }>;
        }>(`/api/v1/stalker/items?projectId=${projId}&activeOnly=false`, aliceCookie);
        expect(stalkerList.items.find((i) => i.correlationKey === svcKey)).toMatchObject({
          matrixState: "declare",
          status: "completed",
          isTerminal: true,
        });
        expect(
          (
            await call(composed.app, `/api/v1/literature/cases/${svcCaseId}/why`, {
              cookie: aliceCookie,
            })
          ).status,
        ).toBe(200);
      } finally {
        activeComposed = undefined;
        await shutdownApp(composed, { close: async () => undefined });
      }
    },
    HEAVY,
  );
});
