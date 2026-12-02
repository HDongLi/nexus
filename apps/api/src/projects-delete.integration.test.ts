import type { DatabaseHandle } from "@nexus/db";
import { createProjectsRepo, type ProjectRepo } from "@nexus/projects";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eventCount, reasonsOf, remove, stubChecks } from "./testing/deletion.ts";
import { call, createTestDatabase, type Reply } from "./testing/kit.ts";
import { seedGroup } from "./testing/people.ts";
import {
  clearProjects,
  createdId,
  create,
  leaksPath,
  listing,
  PROJECTS,
  projectGroupRows,
  projectRoots,
  projectRows,
  projectsEvents,
  restage,
  seedProject,
  stage,
  type Roots,
} from "./testing/projects.ts";

/**
 * 删除工程（规格 P-39、P-41、P-42、P-44、P-45、P-46 的工程这一半）：谁能删、看不见回 404、什么时候不删、
 * 事务与收尾的次序、事件、短名可重用、删掉了之后对任何人都不再存在。
 * 会话、沙盒、绑定、在途发布、队列任务这五种挡着的情形在 projects-delete-blockers / projects-delete-deploy；
 * 磁盘那一步在 projects-delete-disk。记录直接种进表里，整个文件只在「短名可重用」那条起真 git。
 */

let database: DatabaseHandle;
let roots: Roots;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
});

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

beforeEach(async () => {
  await clearProjects(database.db);
});

/** 删之前的现场：记录、关系、目录、事件，四样前后比。 */
async function scene(root: string) {
  return {
    records: await projectRows(database.db),
    groups: await projectGroupRows(database.db),
    dirs: await listing(root),
    events: await eventCount(database.db),
  };
}

let serial = 0;

/** 甲的一个工程，带仓库目录和一个组的关系（组名每次不同：组名全平台唯一）。 */
async function owned(options: Parameters<typeof stage>[2] = {}) {
  const troupe = await stage(database.db, await roots.fresh(), options);
  const project = await seedProject(
    database.db,
    { slug: "alpha", createdById: troupe.alice.user.id },
    troupe.root,
  );
  serial += 1;
  const group = await seedGroup(database.db, { name: `dev-${String(serial)}` });
  await database.db.execute(
    sql`insert into project_groups (project_id, group_id) values (${project.id}, ${group.id})`,
  );
  return { ...troupe, id: project.id, groupId: group.id };
}

describe("谁能删（规格 P-39）", () => {
  it("创建者删自己建的：200 { ok: true }，记录和仓库目录都没了；管理员删别人建的：200", async () => {
    const { api, id, root, alice, bob, chief } = await owned();
    const bobs = await seedProject(database.db, { slug: "bobs", createdById: bob.user.id }, root);
    const reply = await remove(api.app, alice.cookie, id, "req-del-1");
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ ok: true });
    expect(reply.requestId).toBe("req-del-1");
    expect((await projectRows(database.db)).map((row) => row.id)).toEqual([bobs.id]);
    expect(await listing(root)).toEqual([`${bobs.id}.git`]);

    const byAdmin = await remove(api.app, chief.cookie, bobs.id);
    expect(byAdmin.status).toBe(200);
    expect(await projectRows(database.db)).toEqual([]);
    expect(await listing(root)).toEqual([]);
  });

  it("看得见但不是创建者也不是管理员：403 projects_forbidden，形状只有 code、message、requestId；记录还在", async () => {
    const { api, id, root, bob } = await owned({ canSee: () => ({ kind: "all" as const }) });
    const reply = await remove(api.app, bob.cookie, id, "req-403");
    expect(reply.status).toBe(403);
    expect(reply.error).toMatchObject({
      code: "projects_forbidden",
      requestId: "req-403",
    });
    expect(Object.keys(reply.error ?? {}).sort()).toEqual(["code", "message", "requestId"]);
    expect((await projectRows(database.db)).map((row) => row.id)).toEqual([id]);
    expect(leaksPath(JSON.stringify(reply.body), root)).toBe(false);
  });

  it("看不见的：404 not_found，响应体与删一个不存在的编号去掉 requestId 后逐字相等", async () => {
    const { api, id, bob } = await owned();
    const strip = (reply: Reply) => {
      const { requestId: _requestId, ...rest } = reply.error ?? {};
      return { status: reply.status, error: rest };
    };
    const invisible = await remove(api.app, bob.cookie, id);
    const missing = await remove(api.app, bob.cookie, randomUUID());
    expect(invisible.status).toBe(404);
    expect(invisible.error?.code).toBe("not_found");
    expect(strip(invisible)).toEqual(strip(missing));
    expect((await projectRows(database.db)).map((row) => row.id)).toEqual([id]);
  });

  it("projectId 不是 UUID：400 invalid_request，库和目录不变；未登录：401 auth_required", async () => {
    const { api, id, root, alice } = await owned();
    const before = await scene(root);
    const bad = await call(api.app, "/api/v1/projects/not-a-uuid", {
      method: "DELETE",
      cookie: alice.cookie,
    });
    expect(bad.status).toBe(400);
    expect(bad.error?.code).toBe("invalid_request");
    const anonymous = await call(api.app, PROJECTS.member(id), { method: "DELETE" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.error?.code).toBe("auth_required");
    expect(await scene(root)).toEqual(before);
  });
});

describe("什么时候不删（规格 P-40、P-41）", () => {
  it("有挡着的：409 projects_delete_blocked，reasons 恰是那几种、次序照表；message 把每一种都说到；库、事件、磁盘都没动", async () => {
    const { checks } = stubChecks({ runningSessions: 1, enabledBindings: 2 });
    const { api, id, root, alice } = await owned({ deletionChecks: checks });
    const before = await scene(root);
    const reply = await remove(api.app, alice.cookie, id, "req-409");
    expect(reply.status).toBe(409);
    expect(reply.error).toMatchObject({
      code: "projects_delete_blocked",
      requestId: "req-409",
      details: { reasons: ["session_running", "binding_enabled"] },
    });
    expect(reasonsOf(reply)).toEqual(["session_running", "binding_enabled"]);
    expect(reply.error?.message).toBe(
      "这个工程现在删不了：有会话的助手还在运行；有启用中的发布绑定。先处理这些再删。",
    );
    expect(leaksPath(JSON.stringify(reply.body), root)).toBe(false);
    expect(await scene(root)).toEqual(before);
  });

  it("查询抛错的那一句往上抛：500 internal_error，带请求号；什么都不动", async () => {
    const { checks } = stubChecks();
    checks.bindings = async () => {
      throw new Error("桩：库连不上");
    };
    const { api, id, root, alice } = await owned({ deletionChecks: checks });
    const before = await scene(root);
    const reply = await remove(api.app, alice.cookie, id, "req-500");
    expect(reply.status).toBe(500);
    expect(reply.error).toMatchObject({ code: "internal_error", requestId: "req-500" });
    expect(await scene(root)).toEqual(before);
  });
});

describe("事务里（规格 P-42、P-44）", () => {
  it("删成后读表：projects 没有它，project_groups 没有它的行；事件一条，type、source、subject、键集合、traceId 照表", async () => {
    const { api, id, alice } = await owned();
    const reply = await remove(api.app, alice.cookie, id, "trace-del");
    expect(reply.status).toBe(200);
    expect(await projectRows(database.db)).toEqual([]);
    expect(await projectGroupRows(database.db)).toEqual([]);
    const events = await projectsEvents(database.db);
    expect(events).toEqual([
      {
        type: "projects.project.deleted",
        source: "projects",
        subject: id,
        payload: { projectId: id, slug: "alpha", actorId: alice.user.id },
        trace_id: reply.requestId,
      },
    ]);
    expect(reply.requestId).toBe("trace-del");
  });

  it("事件和删除同一个事务：仓储写入之后抛错，回 500；记录、关系、事件、目录都与删之前相同", async () => {
    const good = await owned();
    const real = createProjectsRepo();
    const blowing: ProjectRepo = {
      ...real,
      delete: async (tx, projectId) => {
        await real.delete(tx, projectId);
        throw new Error("写入之后磁盘满了");
      },
    };
    const again = await restage(database.db, good.root, good, { repo: blowing });
    const before = await scene(good.root);
    const reply = await remove(again.api.app, again.alice.cookie, good.id, "req-blow");
    expect(reply.status).toBe(500);
    expect(reply.error).toMatchObject({ code: "internal_error", requestId: reply.requestId });
    expect(await scene(good.root)).toEqual(before);
  });
});

describe("短名可重用（规格 P-45）", () => {
  it("删后用同一个短名新建：201，编号不同，PROJECTS_ROOT 恰好多一个 <新编号>.git", async () => {
    const { api, root, alice } = await stage(database.db, await roots.fresh());
    const old = createdId(await create(api.app, alice.cookie, { slug: "alpha" }, "trace-old"));
    expect((await remove(api.app, alice.cookie, old)).status).toBe(200);
    const fresh = createdId(await create(api.app, alice.cookie, { slug: "alpha" }, "trace-new"));
    expect(fresh).not.toBe(old);
    expect(await listing(root)).toEqual([`${fresh}.git`]);
    const detail = await call(api.app, PROJECTS.member(fresh), { cookie: alice.cookie });
    expect(detail.body).toMatchObject({ project: { id: fresh, slug: "alpha" } });
  });
});

describe("删掉了之后（规格 P-46）", () => {
  it("再删一次 404；创建者和管理员两头都看不到它：清单没有，详情、改、会话清单、队列清单都 404，按工程过滤的绑定清单是空数组", async () => {
    const { api, id, alice, chief } = await owned();
    expect((await remove(api.app, alice.cookie, id)).status).toBe(200);
    for (const session of [alice, chief]) {
      const list = await call(api.app, PROJECTS.list, { cookie: session.cookie });
      expect(
        (list.body as { projects: Array<{ id: string }> }).projects.map((p) => p.id),
      ).not.toContain(id);
      for (const reply of [
        await call(api.app, PROJECTS.member(id), { cookie: session.cookie }),
        await call(api.app, PROJECTS.member(id), {
          method: "PATCH",
          cookie: session.cookie,
          body: { displayName: "x" },
        }),
        await remove(api.app, session.cookie, id),
        await call(api.app, `/api/v1/projects/${id}/sessions`, { cookie: session.cookie }),
        await call(api.app, `/api/v1/projects/${id}/queue/tasks`, { cookie: session.cookie }),
      ]) {
        expect(reply.status).toBe(404);
        expect(reply.error?.code).toBe("not_found");
      }
      const bindings = await call(api.app, `/api/v1/bindings?projectId=${id}`, {
        cookie: session.cookie,
      });
      expect(bindings.status).toBe(200);
      expect(bindings.body).toEqual({ bindings: [] });
    }
  });
});
