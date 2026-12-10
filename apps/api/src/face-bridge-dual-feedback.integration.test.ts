import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALPHA_NODE,
  ALPHA_SECRET,
  BETA_NODE,
  USER_PASS,
  createDualBridgeWorld,
  httpJson,
  signedM2mCall,
  type DualBridgeWorld,
} from "./testing/face-bridge-stage.ts";

/**
 * 双独立 PGlite + 真实 127.0.0.1 HTTP 跨面协同桥集成测试（下半部：场景 C & D；2026-12-10 T-0117，设计 2B §6）：
 * - 场景 C：Prod 提单即时可见与防脑裂 409 → Dev 汇聚幂等与未建仓短名保底 → Dev 写 internal 备注/入队/队列完结 →
 *   回写源 Prod 严格剥离 internal 备注 + Prod 追加留言重开 Dev 意见单；
 * - 场景 D：对端暂时离线主请求仍即时回 201、发件箱记录退避与恢复后自动追平。
 */

const HEAVY = 90_000;
const MERGE_COMMIT_40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

let world: DualBridgeWorld;

beforeAll(async () => {
  world = await createDualBridgeWorld();
}, HEAVY);

afterAll(async () => {
  await world?.cleanup();
});

describe("部署面路由隔离与状态探测（设计 2B §5.1）", () => {
  it("Prod 与 Dev 各自报告跨面桥拓扑，未挂载至本面的端点一律回 404", async () => {
    const prodOrigin = world.prodServer.origin;
    const devOrigin = world.devServer.origin;

    const prodStatus = await httpJson(prodOrigin, "/api/v1/bridge/status", {
      cookie: world.prodAdmin.cookie,
    });
    expect(prodStatus.status).toBe(200);
    expect(prodStatus.body).toEqual({
      mode: "prod",
      nodeId: ALPHA_NODE,
      targetDevOrigin: devOrigin,
      peerNodes: [],
    });

    const devStatus = await httpJson(devOrigin, "/api/v1/bridge/status", {
      cookie: world.devAdmin.cookie,
    });
    expect(devStatus.status).toBe(200);
    expect(devStatus.body).toEqual({
      mode: "dev",
      nodeId: null,
      targetDevOrigin: null,
      peerNodes: [ALPHA_NODE, BETA_NODE],
    });

    for (const [origin, path, method, cookie, body] of [
      [prodOrigin, "/api/v1/bridge/synced-users", "GET", world.prodAdmin.cookie, undefined],
      [prodOrigin, "/api/v1/bridge/sso-exchange", "POST", undefined, { ticket: "x".repeat(32) }],
      [prodOrigin, "/api/v1/bridge/m2m/tickets", "POST", undefined, undefined],
      [devOrigin, "/api/v1/bridge/sso-tickets", "POST", world.devAdmin.cookie, {}],
      [devOrigin, "/api/v1/bridge/m2m/feedback-updates", "POST", undefined, undefined],
    ] as const) {
      const res = await httpJson(origin, path, { method, cookie, body });
      expect(res.status, `${origin}${path}`).toBe(404);
    }
  });
});

describe("场景 C & D：跨面意见汇聚、完结回写剥离 internal 备注、追加留言重开与对端离线退避追平", () => {
  it(
    "Prod 意见汇聚至 Dev（含未建仓短名保底）→ Dev 内部备注/入队/完结回写 Prod 零 internal 泄露 → Prod 留言重开 + 断网退避恢复",
    async () => {
      const prodOrigin = world.prodServer.origin;
      const devOrigin = world.devServer.origin;
      const bobProd = await world.oidcLoginOnProd({
        sub: "oidc-sub-bob-fb",
        preferredUsername: "bob",
        name: "鲍勃",
      });
      await world.flushProdToDev();

      // 1. Prod 与 Dev 各自建 billing-portal（不同 UUID），外加 Prod 独有 ext-portal
      const prodCaller = { id: world.prodAdmin.id, isAdmin: true, groupIds: [] };
      const prodBilling = await world.prodApi.projects.service.create(prodCaller, {
        slug: "billing-portal",
        displayName: "账单门户",
      });
      const prodExt = await world.prodApi.projects.service.create(prodCaller, {
        slug: "ext-portal",
        displayName: "外链门户",
      });
      if (prodBilling.kind !== "ok" || prodExt.kind !== "ok") throw new Error("Prod 建工程失败");

      for (const pid of [prodBilling.project.id, prodExt.project.id]) {
        const acc = await httpJson(prodOrigin, `/api/v1/projects/${pid}/access`, {
          method: "PUT",
          cookie: world.prodAdmin.cookie,
          body: { groupIds: [], userIds: [bobProd.userId] },
        });
        expect(acc.status).toBe(200);
      }

      const devBillingRes = await httpJson(devOrigin, "/api/v1/projects", {
        method: "POST",
        cookie: world.devAdmin.cookie,
        body: { slug: "billing-portal", displayName: "账单门户研发仓" },
      });
      expect(devBillingRes.status).toBe(201);
      const devBillingId = (devBillingRes.body as { project: { id: string } }).project.id;
      expect(devBillingId).not.toBe(prodBilling.project.id);

      // 2. bob 在 Prod 提交意见：本地 mine 即时可见；Prod 分拣写路由全部回 409 feedback_managed_on_dev
      const sub1 = await httpJson(prodOrigin, "/api/v1/feedback", {
        method: "POST",
        cookie: bobProd.cookie,
        body: { projectId: prodBilling.project.id, type: "bug", text: "导出账单按钮无响应" },
      });
      expect(sub1.status).toBe(201);
      const prodFbId = (sub1.body as { item: { id: string } }).item.id;

      const mineBefore = await httpJson(prodOrigin, "/api/v1/feedback/mine", {
        cookie: bobProd.cookie,
      });
      expect(
        (mineBefore.body as { items: Array<{ id: string }> }).items.map((i) => i.id),
      ).toContain(prodFbId);

      for (const action of ["reject", "question", "note"]) {
        const blocked = await httpJson(prodOrigin, `/api/v1/feedback/${prodFbId}/${action}`, {
          method: "POST",
          cookie: world.prodAdmin.cookie,
          body: { text: "试图在生产面直接分拣" },
        });
        expect(blocked.status).toBe(409);
        expect(blocked.error?.code).toBe("feedback_managed_on_dev");
      }

      await world.flushProdToDev();

      // 验证 Dev 按 projectSlug 映射至 devBillingId、支持 ?sourceNode=prod-alpha 过滤，且重复投递幂等
      const devList = await httpJson(devOrigin, `/api/v1/feedback?sourceNode=${ALPHA_NODE}`, {
        cookie: world.devAdmin.cookie,
      });
      expect(devList.status).toBe(200);
      const devItems = (
        devList.body as {
          items: Array<{
            id: string;
            projectId: string;
            sourceNode: string;
            remoteFeedbackId: string;
          }>;
        }
      ).items;
      expect(devItems).toHaveLength(1);
      expect(devItems[0]).toMatchObject({
        projectId: devBillingId,
        sourceNode: ALPHA_NODE,
        remoteFeedbackId: prodFbId,
      });
      const devFbId = devItems[0]!.id;

      const dupForward = await signedM2mCall(devOrigin, "/api/v1/bridge/m2m/feedback", {
        nodeId: ALPHA_NODE,
        secret: ALPHA_SECRET,
        timestampSeconds: Math.floor(world.time.now().getTime() / 1000),
        body: {
          kind: "feedback_submit",
          remoteFeedbackId: prodFbId,
          remoteProjectId: prodBilling.project.id,
          projectSlug: "billing-portal",
          type: "bug",
          text: "导出账单按钮无响应",
          authorUsername: "bob",
          authorDisplayName: "鲍勃",
          createdAt: world.time.now().toISOString(),
        },
      });
      expect(dupForward.status).toBe(200);
      expect(dupForward.body).toEqual({ devFeedbackId: devFbId, deduplicated: true });

      // 未匹配 projectSlug 保底落 remoteProjectId 不丢单
      world.time.tick(61_000);
      const subUnmatched = await httpJson(prodOrigin, "/api/v1/feedback", {
        method: "POST",
        cookie: bobProd.cookie,
        body: { projectId: prodExt.project.id, type: "idea", text: "希望外链门户支持深色模式" },
      });
      expect(subUnmatched.status).toBe(201);
      await world.flushProdToDev();
      const devList2 = (
        (
          await httpJson(devOrigin, `/api/v1/feedback?sourceNode=${ALPHA_NODE}`, {
            cookie: world.devAdmin.cookie,
          })
        ).body as { items: Array<{ projectId: string; text: string }> }
      ).items;
      expect(
        devList2.some(
          (i) => i.projectId === prodExt.project.id && i.text.includes("[源节点工程: ext-portal]"),
        ),
      ).toBe(true);

      // 3. 系统管理员在 Dev 写 internal 备注 → accept 进队列 → 完结回写 Prod（严格剥离 internal）
      const noteRes = await httpJson(devOrigin, `/api/v1/feedback/${devFbId}/note`, {
        method: "POST",
        cookie: world.devAdmin.cookie,
        body: { text: "内部备注：网关连接池耗尽，仅研发可见" },
      });
      expect(noteRes.status).toBe(200);

      const acceptRes = await httpJson(devOrigin, `/api/v1/feedback/${devFbId}/accept`, {
        method: "POST",
        cookie: world.devAdmin.cookie,
        body: { text: "已排入研发队列修复账单导出" },
      });
      expect(acceptRes.status).toBe(200);
      const taskId = (acceptRes.body as { task: { id: string } }).task.id;

      await world.devApi.feedback.service.onTaskSettled({
        taskId,
        projectId: devBillingId,
        status: "done",
        mergeCommit: MERGE_COMMIT_40,
        reason: "",
        source: "feedback",
        dedupeKey: `feedback:${devFbId}`,
      });
      await world.flushDevToProd();

      const mineDone = await httpJson(prodOrigin, "/api/v1/feedback/mine", {
        cookie: bobProd.cookie,
      });
      const syncedItem = (
        mineDone.body as {
          items: Array<{
            id: string;
            status: string;
            mergeCommit: string;
            posts: Array<{ kind: string; createdById: string | null; text: string }>;
          }>;
        }
      ).items.find((i) => i.id === prodFbId)!;
      expect(syncedItem.status).toBe("done");
      expect(syncedItem.mergeCommit).toBe(MERGE_COMMIT_40);
      expect(syncedItem.posts.map((p) => p.kind)).toEqual(["answer", "notice"]);
      expect(syncedItem.posts.every((p) => p.createdById === null)).toBe(true);

      const prodInternalCount = (
        await world.prodDb.db.execute(
          sql`select count(*)::int as c from feedback_posts where kind = 'internal'`,
        )
      ).rows[0] as { c: number };
      expect(prodInternalCount.c).toBe(0);

      // 4. bob 在 Prod 追加留言 → 同步重开 Dev 意见单回 pending
      world.time.tick(61_000);
      const replyRes = await httpJson(prodOrigin, `/api/v1/feedback/${prodFbId}/replies`, {
        method: "POST",
        cookie: bobProd.cookie,
        body: { text: "Safari 浏览器下仍有复现" },
      });
      expect(replyRes.status).toBe(201);
      await world.flushProdToDev();

      const devReopened = (
        (
          await httpJson(devOrigin, `/api/v1/feedback?sourceNode=${ALPHA_NODE}`, {
            cookie: world.devAdmin.cookie,
          })
        ).body as {
          items: Array<{
            id: string;
            status: string;
            posts: Array<{ kind: string; text: string }>;
          }>;
        }
      ).items.find((i) => i.id === devFbId)!;
      expect(devReopened.status).toBe("pending");
      expect(
        devReopened.posts.some((p) => p.kind === "user" && p.text === "Safari 浏览器下仍有复现"),
      ).toBe(true);

      // 5. 场景 D：Dev 暂时离线 → Prod 建号与提单主请求仍即时回 201 且发件箱退避 → 恢复后自动追平
      world.devServer.setOffline(true);
      world.time.tick(61_000);
      const offlineUser = await httpJson(prodOrigin, "/api/v1/users", {
        method: "POST",
        cookie: world.prodAdmin.cookie,
        body: { username: "carol", password: USER_PASS, displayName: "卡罗尔" },
      });
      expect(offlineUser.status).toBe(201);
      const offlineFb = await httpJson(prodOrigin, "/api/v1/feedback", {
        method: "POST",
        cookie: bobProd.cookie,
        body: { projectId: prodBilling.project.id, type: "question", text: "断网期间提的问题单" },
      });
      expect(offlineFb.status).toBe(201);

      await world.prodApi.faceBridge.service.flushOutbox();
      const backoffRows = (
        await world.prodDb.db.execute(
          sql`select kind, status, attempts, last_error from face_bridge_outbox where status = 'pending'`,
        )
      ).rows as Array<{
        kind: string;
        status: string;
        attempts: number;
        last_error: string | null;
      }>;
      expect(backoffRows.length).toBeGreaterThanOrEqual(2);
      expect(backoffRows.every((r) => r.attempts >= 1 && r.last_error !== null)).toBe(true);

      world.devServer.setOffline(false);
      world.time.tick(10_000);
      await world.flushProdToDev();

      const remainingPending = (
        await world.prodDb.db.execute(
          sql`select count(*)::int as c from face_bridge_outbox where status = 'pending'`,
        )
      ).rows[0] as { c: number };
      expect(remainingPending.c).toBe(0);

      const devCarol = (
        await world.devDb.db.execute(
          sql`select username, source_node from identity_users where username = 'carol'`,
        )
      ).rows;
      expect(devCarol).toEqual([{ username: "carol", source_node: ALPHA_NODE }]);
      const devAfterRecover = (
        (
          await httpJson(devOrigin, `/api/v1/feedback?sourceNode=${ALPHA_NODE}`, {
            cookie: world.devAdmin.cookie,
          })
        ).body as { items: Array<{ text: string }> }
      ).items;
      expect(devAfterRecover.some((i) => i.text === "断网期间提的问题单")).toBe(true);
    },
    HEAVY,
  );
});
