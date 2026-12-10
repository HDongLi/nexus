import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import { seedGroup } from "./testing/people.ts";
import { createdId, projectsEvents } from "./testing/projects.ts";
import { createTwoTierWorld, type TwoTierWorld } from "./testing/two-tier-admin-stage.ts";

/**
 * 两级管理员集成测试（下半部：E1-S2 Prod 工程级访问控制、门户自治与「生产权限不上开发面」硬隔离，2026-12-10 T-0115）。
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

describe("E1-S2 Prod 工程级访问控制、门户自治与「生产权限不上开发面」硬隔离", () => {
  it(
    "工程管理员自治配置 /access 与 /portal/admin/apps* 实时联动大厅与 auth/check（X-Nexus-Role=user），且 viewer 绝不上 Dev",
    async () => {
      const allFace = await world.mount("all");
      let pid = "";
      let otherPid = "";
      const slug = "prod-portal-app";
      try {
        const { app } = allFace.api;
        pid = createdId(
          await world.bob.req(app, "/api/v1/projects", { method: "POST", body: { slug } }),
        );
        otherPid = createdId(
          await world.chief.req(app, "/api/v1/projects", {
            method: "POST",
            body: { slug: "chief-only-app" },
          }),
        );
        await world.deployProject(allFace.api, pid, "prod-s2");
      } finally {
        await allFace.close();
      }

      const grp = await seedGroup(database.db, {
        name: "运营一组",
        memberIds: [world.eve.id],
      });

      const prod = await world.mount("prod");
      try {
        const { app } = prod.api;
        const { chief, bob, dave, eve } = world;

        expect((await bob.req(app, `/api/v1/projects/${pid}/collaborators`)).status).toBe(404);
        expect((await chief.req(app, `/api/v1/groups/${grp.id}/projects`)).status).toBe(200);

        const bobAdminApps = await bob.req(app, "/api/v1/portal/admin/apps");
        expect(bobAdminApps.status).toBe(200);
        const appsList = (
          bobAdminApps.body as {
            apps: Array<{
              projectId: string;
              groupCount: number;
              directUserCount: number;
              zeroGroupWarning: boolean;
            }>;
          }
        ).apps;
        expect(appsList.map((a) => a.projectId)).toEqual([pid]);
        expect(appsList[0]).toMatchObject({
          groupCount: 0,
          directUserCount: 0,
          zeroGroupWarning: true,
        });

        expect(
          (
            await bob.req(app, `/api/v1/portal/admin/apps/${otherPid}`, {
              method: "PUT",
              body: {
                entryMode: "subpath",
                subpath: "",
                externalUrl: "",
                icon: "globe",
                description: "越权",
                published: true,
                sortOrder: 0,
              },
            })
          ).error?.code,
        ).toBe("auth_forbidden");

        const putPortal = await bob.req(app, `/api/v1/portal/admin/apps/${pid}`, {
          method: "PUT",
          body: {
            entryMode: "subpath",
            subpath: "",
            externalUrl: "",
            icon: "globe",
            description: "工程管理员自主上架",
            published: true,
            sortOrder: 1,
          },
          requestId: "req-s2-portal",
        });
        expect(putPortal.status).toBe(200);
        const portalEv = await database.db.execute(
          sql`select type, payload from events where source = 'portal' and trace_id = 'req-s2-portal'`,
        );
        expect(portalEv.rows).toHaveLength(1);

        const getAcc = await bob.req(app, `/api/v1/projects/${pid}/access`);
        expect(getAcc.status).toBe(200);
        expect(
          (
            getAcc.body as {
              availableGroups: Array<{ id: string; name: string; memberCount: number }>;
            }
          ).availableGroups,
        ).toContainEqual({ id: grp.id, name: "运营一组", memberCount: 1 });

        expect(
          (
            await bob.req(app, `/api/v1/projects/${pid}/access`, {
              method: "PUT",
              body: { groupIds: [], userIds: [dave.id] },
            })
          ).status,
        ).toBe(200);
        const afterDirectOnly = (
          (await bob.req(app, "/api/v1/portal/admin/apps")).body as {
            apps: Array<{ groupCount: number; directUserCount: number; zeroGroupWarning: boolean }>;
          }
        ).apps[0];
        expect(afterDirectOnly).toMatchObject({
          groupCount: 0,
          directUserCount: 1,
          zeroGroupWarning: false,
        });

        const setAcc = await bob.req(app, `/api/v1/projects/${pid}/access`, {
          method: "PUT",
          body: { groupIds: [grp.id], userIds: [dave.id] },
          requestId: "req-s2-access",
        });
        expect(setAcc.status).toBe(200);
        const accEvents = (await projectsEvents(database.db, "projects.access.changed")).filter(
          (e) => e.trace_id === "req-s2-access",
        );
        expect(accEvents[0]?.payload).toEqual({
          projectId: pid,
          actorId: bob.id,
          groupIds: [grp.id],
          userIds: [dave.id],
          addedGroupIds: [grp.id],
          removedGroupIds: [],
          addedUserIds: [],
          removedUserIds: [],
        });

        for (const viewer of [dave, eve, bob]) {
          const lobby = await viewer.req(app, "/api/v1/portal/apps");
          expect(
            (lobby.body as { apps: Array<{ projectId: string }> }).apps.some(
              (a) => a.projectId === pid,
            ),
          ).toBe(true);
          const check = await viewer.req(app, `/api/auth/check?app=${slug}`);
          expect(check.status).toBe(200);
          expect(check.headers.get("x-nexus-role")).toBe("user");
        }
        const chiefCheck = await chief.req(app, `/api/auth/check?app=${slug}`);
        expect(chiefCheck.headers.get("x-nexus-role")).toBe("admin");

        expect((await dave.req(app, "/api/v1/portal/admin/apps")).error?.code).toBe(
          "auth_forbidden",
        );
        expect(
          (await dave.req(app, `/api/v1/portal/admin/apps/${pid}`, { method: "DELETE" })).error
            ?.code,
        ).toBe("auth_forbidden");

        const resetRes = await bob.req(app, `/api/v1/portal/admin/apps/${pid}`, {
          method: "DELETE",
          requestId: "req-s2-reset",
        });
        expect(resetRes.status).toBe(200);
      } finally {
        await prod.close();
      }

      const unified = await world.mount("all");
      try {
        const { app } = unified.api;
        const { dave } = world;
        expect((await dave.req(app, `/api/auth/check?app=${slug}`)).status).toBe(200);
        expect(
          (
            (await dave.req(app, "/api/v1/overview")).body as {
              projects: Array<{ projectId: string }>;
            }
          ).projects.some((p) => p.projectId === pid),
        ).toBe(false);
        expect(
          (
            (await dave.req(app, "/api/v1/bindings")).body as {
              bindings: Array<{ projectId: string }>;
            }
          ).bindings.some((b) => b.projectId === pid),
        ).toBe(false);
        const daveBatch = await dave.req(app, "/api/v1/batch-dispatch", {
          method: "POST",
          body: { projectIds: [pid], text: "越权派单" },
        });
        expect((daveBatch.body as { summary: { created: number } }).summary.created).toBe(0);
        for (const [method, path, body] of [
          ["PATCH", `/api/v1/projects/${pid}`, { displayName: "x" }],
          ["DELETE", `/api/v1/projects/${pid}`, undefined],
          ["GET", `/api/v1/projects/${pid}/collaborators`, undefined],
          ["GET", `/api/v1/projects/${pid}/sessions`, undefined],
          ["POST", `/api/v1/projects/${pid}/sandboxes`, { task: "no" }],
          ["GET", `/api/v1/projects/${pid}/queue/tasks`, undefined],
          ["GET", `/api/v1/projects/${pid}/preview`, undefined],
          ["GET", `/preview/${slug}`, undefined],
          ["GET", `/api/v1/projects/${pid}/docs/location`, undefined],
          ["POST", `/api/v1/projects/${pid}/docs/files`, { path: "no.md" }],
        ] as const) {
          expect((await dave.req(app, path, { method, body })).status, `dave ${path}`).toBe(404);
        }
        expect(
          (await dave.gitGet(app, `/git/${slug}.git/info/refs?service=git-upload-pack`)).status,
        ).toBe(404);
      } finally {
        await unified.close();
      }
    },
    HEAVY,
  );
});
