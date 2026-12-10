import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import { seedGroup } from "./testing/people.ts";
import { createdId, projectsEvents } from "./testing/projects.ts";
import { createTwoTierWorld, type TwoTierWorld } from "./testing/two-tier-admin-stage.ts";

/**
 * 两级管理员集成测试（上半部：E1-S4 新建自动晋升与移交 + E1-S3 纯粹 Dev 面协作者全链路门禁矩阵，2026-12-10 T-0115）。
 * Prod 面访问授权与「生产权限不上开发面」在姊妹文件 two-tier-admin-prod.integration.test.ts，拆分守住 400 行红线。
 */

const HEAVY = 90_000;

let database: DatabaseHandle;
let world: TwoTierWorld;

beforeAll(async () => {
  database = await createTestDatabase();
  world = await createTwoTierWorld(database.db);
}, HEAVY);

afterAll(async () => {
  await world?.cleanup();
  await database?.close();
});

describe("E1-S4 新建工程自动晋升、管辖列表防误截与系统管理员移交", () => {
  it(
    "普通用户建工程同事务晋升 admin（单事件）、/projects/administered 零误截、chief 移交后原创建者被拒 403/404",
    async () => {
      const mounted = await world.mount("all");
      try {
        const { app } = mounted.api;
        const { chief, alice, bob } = world;

        const createRes = await alice.req(app, "/api/v1/projects", {
          method: "POST",
          body: { slug: "cert-app", displayName: "证书系统" },
          requestId: "req-s4-create",
        });
        const projectId = createdId(createRes);

        const afterCreateEvents = (await projectsEvents(database.db)).filter(
          (e) => e.subject === projectId,
        );
        expect(afterCreateEvents.map((e) => e.type)).toEqual(["projects.project.created"]);

        const aliceAdministered = await alice.req(app, "/api/v1/projects/administered");
        expect(aliceAdministered.status).toBe(200);
        expect(aliceAdministered.body).toEqual({ projectIds: [projectId] });
        expect((await bob.req(app, "/api/v1/projects/administered")).body).toEqual({
          projectIds: [],
        });

        expect((await alice.req(app, `/api/v1/projects/${projectId}/admins`)).body).toEqual({
          projectId,
          userIds: [alice.id],
        });
        expect(
          (
            await alice.req(app, `/api/v1/projects/${projectId}`, {
              method: "PATCH",
              body: { displayName: "证书工程 v1" },
            })
          ).status,
        ).toBe(200);

        const tempId = createdId(
          await alice.req(app, "/api/v1/projects", { method: "POST", body: { slug: "temp-del" } }),
        );
        expect(
          (await alice.req(app, `/api/v1/projects/${tempId}`, { method: "DELETE" })).status,
        ).toBe(200);

        const nonSysSetAdmins = await alice.req(app, `/api/v1/projects/${projectId}/admins`, {
          method: "PUT",
          body: { userIds: [alice.id, bob.id] },
        });
        expect(nonSysSetAdmins.status).toBe(403);
        expect(nonSysSetAdmins.error?.code).toBe("auth_forbidden");

        for (const badIds of [[], [bob.id, bob.id], [randomUUID()]]) {
          const bad = await chief.req(app, `/api/v1/projects/${projectId}/admins`, {
            method: "PUT",
            body: { userIds: badIds },
          });
          expect(bad.status).toBe(400);
          expect(bad.error?.code).toBe("invalid_request");
        }
        expect(
          (
            await chief.req(app, `/api/v1/projects/${randomUUID()}/admins`, {
              method: "PUT",
              body: { userIds: [bob.id] },
            })
          ).status,
        ).toBe(404);

        const transfer = await chief.req(app, `/api/v1/projects/${projectId}/admins`, {
          method: "PUT",
          body: { userIds: [bob.id] },
          requestId: "req-s4-transfer",
        });
        expect(transfer.status).toBe(200);
        expect(transfer.body).toEqual({ projectId, userIds: [bob.id] });

        await chief.req(app, `/api/v1/projects/${projectId}/admins`, {
          method: "PUT",
          body: { userIds: [bob.id] },
        });
        const adminEvents = await projectsEvents(database.db, "projects.admins.changed");
        expect(adminEvents).toHaveLength(1);
        expect(adminEvents[0]).toMatchObject({
          subject: projectId,
          trace_id: "req-s4-transfer",
          payload: {
            projectId,
            actorId: chief.id,
            addedUserIds: [bob.id],
            removedUserIds: [alice.id],
            userIds: [bob.id],
          },
        });

        expect(
          (
            await bob.req(app, `/api/v1/projects/${projectId}/collaborators`, {
              method: "PUT",
              body: { userIds: [alice.id] },
            })
          ).status,
        ).toBe(200);

        for (const [method, path, body] of [
          ["PATCH", `/api/v1/projects/${projectId}`, { displayName: "越权改名" }],
          ["DELETE", `/api/v1/projects/${projectId}`, undefined],
          ["GET", `/api/v1/projects/${projectId}/admins`, undefined],
          ["GET", `/api/v1/projects/${projectId}/collaborators`, undefined],
          ["PUT", `/api/v1/projects/${projectId}/collaborators`, { userIds: [] }],
        ] as const) {
          const res = await alice.req(app, path, { method, body });
          expect(res.status, `${method} ${path}`).toBe(403);
          expect(res.error?.code).toBe("projects_forbidden");
        }

        await bob.req(app, `/api/v1/projects/${projectId}/collaborators`, {
          method: "PUT",
          body: { userIds: [] },
        });
        expect(
          (
            await alice.req(app, `/api/v1/projects/${projectId}`, {
              method: "PATCH",
              body: { displayName: "不可见" },
            })
          ).status,
        ).toBe(404);
        expect(
          (
            await bob.req(app, `/api/v1/projects/${projectId}`, {
              method: "PATCH",
              body: { displayName: "乙正式接管" },
            })
          ).status,
        ).toBe(200);
      } finally {
        await mounted.close();
      }
    },
    HEAVY,
  );
});

describe("E1-S3 纯粹 Dev 面协同编辑赋权与全链路门禁矩阵", () => {
  it(
    "faceMode=dev 屏蔽 access/portal 管理路由且忽略组权限；赋权 editor 全链路放行、禁管理写、收回即 404",
    async () => {
      const dev = await world.mount("dev");
      try {
        const { app } = dev.api;
        const { chief, bob, carol, eve } = world;

        const slug = "dev-matrix";
        const pid = createdId(
          await bob.req(app, "/api/v1/projects", { method: "POST", body: { slug } }),
        );

        const srvGroup = await seedGroup(database.db, {
          name: "dev-srv-grp",
          memberIds: [bob.id, carol.id, eve.id],
        });
        const srvRes = await chief.req(app, "/api/v1/servers", {
          method: "POST",
          body: { name: "dev-srv" },
        });
        const srvId = (srvRes.body as { server: { id: string } }).server.id;
        await chief.req(app, `/api/v1/groups/${srvGroup.id}/servers`, {
          method: "PUT",
          body: { serverIds: [srvId] },
        });
        await chief.req(app, "/api/v1/bindings", {
          method: "POST",
          body: { projectId: pid, serverId: srvId },
        });
        await chief.req(app, `/api/v1/groups/${srvGroup.id}/projects`, {
          method: "PUT",
          body: { projectIds: [pid] },
        });

        expect((await bob.req(app, `/api/v1/projects/${pid}/access`)).status).toBe(404);
        expect(
          (
            await bob.req(app, `/api/v1/projects/${pid}/access`, {
              method: "PUT",
              body: { groupIds: [], userIds: [] },
            })
          ).status,
        ).toBe(404);
        expect((await chief.req(app, "/api/v1/portal/admin/apps")).status).toBe(404);

        const eveList = (await eve.req(app, "/api/v1/projects")).body as {
          projects: Array<{ id: string }>;
        };
        expect(eveList.projects.some((p) => p.id === pid)).toBe(false);
        expect((await eve.req(app, `/api/v1/projects/${pid}`)).status).toBe(404);

        const grant = await bob.req(app, `/api/v1/projects/${pid}/collaborators`, {
          method: "PUT",
          body: { userIds: [bob.id, carol.id] },
          requestId: "req-s3-grant",
        });
        expect(grant.status).toBe(200);
        expect(grant.body).toEqual({
          projectId: pid,
          adminUserIds: [bob.id],
          editorUserIds: [carol.id],
        });
        const collabEvents = (
          await projectsEvents(database.db, "projects.collaborators.changed")
        ).filter((e) => e.trace_id === "req-s3-grant");
        expect(collabEvents[0]?.payload).toEqual({
          projectId: pid,
          actorId: bob.id,
          addedUserIds: [carol.id],
          removedUserIds: [],
          userIds: [carol.id],
        });

        expect(
          (
            (await carol.req(app, "/api/v1/projects")).body as { projects: Array<{ id: string }> }
          ).projects.map((p) => p.id),
        ).toContain(pid);
        expect((await carol.req(app, `/api/v1/projects/${pid}`)).status).toBe(200);
        expect(
          (
            (await carol.req(app, "/api/v1/overview")).body as {
              projects: Array<{ projectId: string }>;
            }
          ).projects.some((p) => p.projectId === pid),
        ).toBe(true);

        const chatRes = await carol.req(app, `/api/v1/projects/${pid}/sessions`, {
          method: "POST",
          body: { kind: "chat", name: "explore-chat" },
        });
        expect(chatRes.status).toBe(201);

        const sbxRes = await carol.req(app, `/api/v1/projects/${pid}/sandboxes`, {
          method: "POST",
          body: { task: "fix-typo" },
        });
        expect(sbxRes.status).toBe(201);
        const sbxId = (sbxRes.body as { sandbox: { id: string } }).sandbox.id;
        expect(
          (
            await carol.req(app, `/api/v1/projects/${pid}/sandboxes/${sbxId}/discard`, {
              method: "POST",
              body: {},
            })
          ).status,
        ).toBe(200);

        const taskRes = await carol.req(app, `/api/v1/projects/${pid}/queue/tasks`, {
          method: "POST",
          body: { text: "补充单测" },
        });
        expect(taskRes.status).toBe(201);
        const taskId = (taskRes.body as { task: { id: string } }).task.id;
        expect(
          (
            await carol.req(app, `/api/v1/projects/${pid}/queue/tasks/${taskId}/cancel`, {
              method: "POST",
            })
          ).status,
        ).toBe(200);

        const batchOk = await carol.req(app, "/api/v1/batch-dispatch", {
          method: "POST",
          body: { projectIds: [pid], text: "批量巡检" },
        });
        expect(batchOk.status).toBe(200);
        expect((batchOk.body as { summary: { created: number } }).summary.created).toBe(1);

        expect((await carol.req(app, `/api/v1/projects/${pid}/preview`)).status).toBe(200);
        expect((await carol.req(app, `/preview/${slug}`)).status).toBe(302);
        expect((await carol.req(app, `/api/v1/projects/${pid}/docs/location`)).status).toBe(200);
        expect(
          (
            await carol.req(app, `/api/v1/projects/${pid}/docs/files`, {
              method: "POST",
              body: { path: "notes.md" },
            })
          ).status,
        ).toBe(201);
        expect(
          (
            (await carol.req(app, "/api/v1/bindings")).body as {
              bindings: Array<{ projectId: string }>;
            }
          ).bindings.some((b) => b.projectId === pid),
        ).toBe(true);
        expect(
          (await carol.gitGet(app, `/git/${slug}.git/info/refs?service=git-upload-pack`)).status,
        ).toBe(200);
        expect(
          (await carol.gitGet(app, `/git/${slug}.git/info/refs?service=git-receive-pack`)).status,
        ).toBe(200);

        expect(
          (await carol.req(app, `/api/v1/projects/${pid}`, { method: "DELETE" })).error?.code,
        ).toBe("projects_forbidden");
        expect(
          (
            await carol.req(app, `/api/v1/projects/${pid}/collaborators`, {
              method: "PUT",
              body: { userIds: [] },
            })
          ).error?.code,
        ).toBe("projects_forbidden");
        expect(
          (
            await carol.req(app, "/api/v1/bindings", {
              method: "POST",
              body: { projectId: pid, serverId: srvId },
            })
          ).error?.code,
        ).toBe("auth_forbidden");

        expect(
          (
            await bob.req(app, `/api/v1/projects/${pid}/collaborators`, {
              method: "PUT",
              body: { userIds: [] },
            })
          ).status,
        ).toBe(200);
        for (const [method, path, body] of [
          ["GET", `/api/v1/projects/${pid}`, undefined],
          ["GET", `/api/v1/projects/${pid}/sessions`, undefined],
          ["POST", `/api/v1/projects/${pid}/sandboxes`, { task: "denied" }],
          ["GET", `/api/v1/projects/${pid}/queue/tasks`, undefined],
          ["GET", `/api/v1/projects/${pid}/preview`, undefined],
          ["GET", `/preview/${slug}`, undefined],
          ["GET", `/api/v1/projects/${pid}/docs/location`, undefined],
          ["POST", `/api/v1/projects/${pid}/docs/files`, { path: "denied.md" }],
        ] as const) {
          expect((await carol.req(app, path, { method, body })).status, path).toBe(404);
        }
        expect(
          (await carol.gitGet(app, `/git/${slug}.git/info/refs?service=git-upload-pack`)).status,
        ).toBe(404);
      } finally {
        await dev.close();
      }
    },
    HEAVY,
  );
});
