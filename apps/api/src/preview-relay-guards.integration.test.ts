import type { DatabaseHandle } from "@nexus/db";
import { projectRepoPath } from "@nexus/projects";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, call, createTestDatabase, type TestApp } from "./testing/kit.ts";
import { create as createProject, createdId, git, signIn } from "./testing/projects.ts";

/**
 * 服务端预览中继鉴权、工程可见性、严格入参、旧路径 404 与声明校验集成测试
 * （PR-02、PR-03、PR-05，2026-12-07）。
 */

const HEAVY = 90_000;

async function pushFiles(
  repoPath: string,
  branch: string,
  files: Record<string, string>,
): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), "nexus-preview-guard-git-"));
  const gitEnv = {
    GIT_AUTHOR_NAME: "tester",
    GIT_AUTHOR_EMAIL: "tester@example.test",
    GIT_COMMITTER_NAME: "tester",
    GIT_COMMITTER_EMAIL: "tester@example.test",
  };
  try {
    await git(["clone", repoPath, work], undefined, gitEnv);
    for (const [rel, content] of Object.entries(files)) {
      await writeFile(join(work, rel), content, "utf8");
    }
    await git(["add", "-A"], work, gitEnv);
    await git(["commit", "-m", `update ${branch}`], work, gitEnv);
    await git(["push", "origin", `HEAD:${branch}`], work, gitEnv);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function previewEvents(db: DatabaseHandle["db"], projectId: string) {
  const res = await db.execute(
    sql`select type from events where source = 'preview-relay' and subject = ${projectId} order by id`,
  );
  return res.rows;
}

let database: DatabaseHandle;
let root: string;
let projectsRoot: string;
let app: TestApp;

beforeAll(async () => {
  database = await createTestDatabase();
  root = await mkdtemp(join(tmpdir(), "nexus-preview-guards-"));
  projectsRoot = join(root, "projects");
  app = await boot({
    db: database.db,
    projectsRoot,
    dataDir: join(root, "data"),
    previewRoot: join(root, "previews"),
  });
}, HEAVY);

afterAll(async () => {
  await app.previewRelay.service.shutdown();
  await database.close();
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
});

describe("鉴权、可见性、严格入参、旧路径 404 与声明校验（PR-02、PR-03、PR-05）", () => {
  it(
    "未登录回 401（伪造回环与身份头无效）；乙访问甲工程全 7 路由与代理回同字 404；旧路径全 404",
    async () => {
      const alice = await signIn(database.db, app.app, "alice");
      const bob = await signIn(database.db, app.app, "bob");
      const pid = createdId(await createProject(app.app, alice.cookie, { slug: "sec-proj" }));
      const missingId = randomUUID();

      const routes: Array<[string, string, unknown?]> = [
        ["GET", "/api/v1/previews"],
        ["GET", `/api/v1/projects/${pid}/preview`],
        ["POST", `/api/v1/projects/${pid}/preview/start`, {}],
        ["POST", `/api/v1/projects/${pid}/preview/stop`],
        ["POST", `/api/v1/projects/${pid}/preview/restart`, {}],
        ["POST", `/api/v1/projects/${pid}/preview/version-check`],
        ["GET", `/api/v1/projects/${pid}/preview/log`],
      ];

      const spoofHeaders = {
        "x-forwarded-for": "127.0.0.1",
        "x-real-ip": "127.0.0.1",
        "x-nexus-user": "chief",
        "x-nexus-role": "admin",
      };
      for (const [method, path, body] of routes) {
        const res = await call(app.app, path, { method, headers: spoofHeaders, body });
        expect(res.status, `${method} ${path}`).toBe(401);
        expect(res.error?.code).toBe("auth_required");
      }
      const proxyNoAuth = await call(app.app, "/preview/sec-proj/", { headers: spoofHeaders });
      expect(proxyNoAuth.status).toBe(401);

      for (const [method, suffix, body] of [
        ["GET", "", undefined],
        ["POST", "/start", {}],
        ["POST", "/stop", undefined],
        ["POST", "/restart", {}],
        ["POST", "/version-check", undefined],
        ["GET", "/log", undefined],
      ] as const) {
        const hidden = await call(app.app, `/api/v1/projects/${pid}/preview${suffix}`, {
          method,
          cookie: bob.cookie,
          body,
        });
        const absent = await call(app.app, `/api/v1/projects/${missingId}/preview${suffix}`, {
          method,
          cookie: bob.cookie,
          body,
        });
        expect(hidden.status).toBe(404);
        expect(absent.status).toBe(404);
        expect(hidden.error?.code).toBe("not_found");
        expect(hidden.error?.message).toBe(absent.error?.message);
      }
      const bobProxy = await call(app.app, "/preview/sec-proj/", { cookie: bob.cookie });
      const missingProxy = await call(app.app, "/preview/no-such-slug/", { cookie: bob.cookie });
      expect(bobProxy.status).toBe(404);
      expect(bobProxy.error?.message).toBe(missingProxy.error?.message);

      // 严格入参：非法 UUID、未知键、越界 tailBytes 回 400
      expect(
        (await call(app.app, "/api/v1/projects/not-a-uuid/preview", { cookie: alice.cookie }))
          .status,
      ).toBe(400);
      for (const badBody of [
        { port: 19100 },
        { host: "0.0.0.0" },
        { command: "id" },
        { env: { A: "1" } },
        { url: "http://127.0.0.1" },
        { sandboxId: "not-uuid" },
      ]) {
        const r = await call(app.app, `/api/v1/projects/${pid}/preview/start`, {
          method: "POST",
          cookie: alice.cookie,
          body: badBody,
        });
        expect(r.status, JSON.stringify(badBody)).toBe(400);
        expect(r.error?.code).toBe("invalid_request");
      }
      for (const qStr of ["tailBytes=0", "tailBytes=65537", "tailBytes=abc", "extra=1"]) {
        const r = await call(app.app, `/api/v1/projects/${pid}/preview/log?${qStr}`, {
          cookie: alice.cookie,
        });
        expect(r.status, qStr).toBe(400);
      }

      // 旧本机端路径全部回 404
      for (const legacy of [
        "/api/projects/sec-proj/start",
        "/dev-preview/start",
        "/sync-restart",
        "/version-check",
        "/log",
        "/status",
      ]) {
        const r = await call(app.app, legacy, { method: "POST", cookie: alice.cookie });
        expect(r.status, legacy).toBe(404);
      }

      // 缺少声明与坏声明均回 422 且表/事件零新增（PR-05）
      const miss = await call(app.app, `/api/v1/projects/${pid}/preview/start`, {
        method: "POST",
        cookie: alice.cookie,
        body: {},
      });
      expect(miss.status).toBe(422);
      expect(miss.error?.code).toBe("preview_relay_declaration_missing");
      expect(await previewEvents(database.db, pid)).toHaveLength(0);

      await pushFiles(projectRepoPath(projectsRoot, pid), "main", {
        "nexus.preview.json": JSON.stringify({ start: "   ", extra: 1 }),
      });
      const invalid = await call(app.app, `/api/v1/projects/${pid}/preview/start`, {
        method: "POST",
        cookie: alice.cookie,
        body: {},
      });
      expect(invalid.status).toBe(422);
      expect(invalid.error?.code).toBe("preview_relay_declaration_invalid");
      expect(await previewEvents(database.db, pid)).toHaveLength(0);
    },
    HEAVY,
  );
});
