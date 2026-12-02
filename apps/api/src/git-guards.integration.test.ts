import type { DatabaseHandle } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  basic,
  bearer,
  createToken,
  errorOf,
  gitCall,
  gitHttp,
  listenOnLoopback,
} from "./testing/git-stage.ts";
import {
  boot,
  call,
  cookieValue,
  createTestDatabase,
  dumpWarnings,
  type TestApp,
} from "./testing/kit.ts";
import {
  clearProjects,
  createdId,
  create,
  HEAVY,
  projectRoots,
  signIn,
  type Roots,
} from "./testing/projects.ts";

/**
 * Git 端点的闸（规格 GA-02、GA-03、GA-05 到 GA-09、GA-13，2026-12-02）：四条端点、哑协议不认、认证的写法、
 * 令牌只在 Git 端点上是凭据、不过来源校验、看不见按不存在回。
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

const BASE = "/git/alpha.git";
const UPLOAD_ADVERTISEMENT = "application/x-git-upload-pack-advertisement";
const RECEIVE_ADVERTISEMENT = "application/x-git-receive-pack-advertisement";
const UPLOAD_RESULT = "application/x-git-upload-pack-result";
const RECEIVE_RESULT = "application/x-git-receive-pack-result";

/** 带给定请求头打四条端点，回状态码和类型。POST 的正文是一个 flush（最小的合法请求）。 */
async function four(
  app: TestApp["app"],
  headers: Record<string, string>,
  slug = "alpha",
): Promise<Array<{ status: number; type: string | null; www: string | null }>> {
  const base = `/git/${slug}.git`;
  const post = (service: string, type: string) =>
    gitCall(app, `${base}/${service}`, {
      method: "POST",
      headers: { ...headers, "content-type": type },
      body: "0000",
    });
  const replies = [
    await gitCall(app, `${base}/info/refs?service=git-upload-pack`, { headers }),
    await gitCall(app, `${base}/info/refs?service=git-receive-pack`, { headers }),
    await post("git-upload-pack", "application/x-git-upload-pack-request"),
    await post("git-receive-pack", "application/x-git-receive-pack-request"),
  ];
  return replies.map((reply) => ({
    status: reply.status,
    type: reply.headers.get("content-type"),
    www: reply.headers.get("www-authenticate"),
  }));
}

describe("四条端点（规格 GA-02、GA-03）", () => {
  it("带有效令牌打四条：状态码和类型与表一致", async () => {
    const root = await roots.fresh();
    const api = await boot({ db: database.db, projectsRoot: root });
    const alice = await signIn(database.db, api.app, "alice");
    const token = await createToken(api.app, alice.cookie, "laptop");
    createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
    const replies = await four(api.app, bearer(token.secret));
    expect(replies, dumpWarnings(api)).toEqual([
      { status: 200, type: UPLOAD_ADVERTISEMENT, www: null },
      { status: 200, type: RECEIVE_ADVERTISEMENT, www: null },
      { status: 200, type: UPLOAD_RESULT, www: null },
      { status: 200, type: RECEIVE_RESULT, www: null },
    ]);
  });

  it("/git、/git/、/git/<短名>、/git/<短名>.git/别的（HEAD、objects/info/packs、refs/heads/main）、不带 service、service= 别的值、GET 打服务地址、POST 打 info/refs 各回 404；仓库里的文件一个都取不到", async () => {
    const root = await roots.fresh();
    const api = await boot({ db: database.db, projectsRoot: root });
    const alice = await signIn(database.db, api.app, "alice");
    const token = await createToken(api.app, alice.cookie, "laptop");
    createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
    const headers = bearer(token.secret);
    const gets = [
      "/git",
      "/git/",
      "/git/alpha",
      "/git/alpha.git",
      `${BASE}/HEAD`,
      `${BASE}/objects/info/packs`,
      `${BASE}/objects/`,
      `${BASE}/refs/heads/main`,
      `${BASE}/info/refs`,
      `${BASE}/info/refs?service=`,
      `${BASE}/info/refs?service=git-upload-pack&x=1`,
      `${BASE}/info/refs?service=foo`,
      `${BASE}/git-upload-pack`,
      `${BASE}/git-receive-pack`,
      "/git/Alpha.git/info/refs?service=git-upload-pack",
      "/git/no-such-slug.git/info/refs?service=git-upload-pack",
    ];
    const replies = [];
    for (const path of gets) replies.push(await gitCall(api.app, path, { headers }));
    replies.push(
      await gitCall(api.app, `${BASE}/info/refs?service=git-upload-pack`, {
        method: "POST",
        headers,
        body: "0000",
      }),
    );
    for (const reply of replies) {
      expect(reply.status, dumpWarnings(api)).toBe(404);
      expect(errorOf(reply).code).toBe("not_found");
    }
    // 仓库里的文件一个都取不到：正文里没有裸仓库里的任何内容
    const joined = replies.map((reply) => reply.text).join("\n");
    expect(joined).not.toContain("ref: refs/heads/main");
    expect(joined).not.toContain("Initial commit");
    expect(joined).not.toMatch(/[0-9a-f]{40}/u);
  });
});

describe("认证（规格 GA-05 到 GA-08）", () => {
  it(
    "Basic 的用户名空着、乱填、填账号名三种都克隆成功，Bearer 也克隆成功",
    async () => {
      const root = await roots.fresh();
      const api = await boot({ db: database.db, projectsRoot: root });
      const alice = await signIn(database.db, api.app, "alice");
      const token = await createToken(api.app, alice.cookie, "laptop");
      createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
      const listener = await listenOnLoopback(api.app);
      try {
        for (const [index, options] of [
          { username: "" },
          { username: "whoever" },
          { username: "alice" },
          { bearer: true },
        ].entries()) {
          const repo = join(root, `c${String(index)}`);
          const cloned = await gitHttp(["clone", "-q", listener.gitUrl("alpha"), repo], root, {
            secret: token.secret,
            work: root,
            ...options,
          });
          expect(
            cloned.code,
            `${JSON.stringify(options)}：${cloned.stderr}\n${dumpWarnings(api)}`,
          ).toBe(0);
        }
      } finally {
        await listener.close();
      }
    },
    HEAVY,
  );

  it("带有效会话 cookie、不带 Authorization 打四条都是 401；拿一个有效的会话凭据当令牌：401；没带凭据的 401 有 WWW-Authenticate: Basic", async () => {
    const root = await roots.fresh();
    const api = await boot({ db: database.db, projectsRoot: root });
    const alice = await signIn(database.db, api.app, "alice");
    createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
    const cookie = alice.cookie;
    const sessionSecret = cookieValue(cookie);
    const anonymous = await four(api.app, {});
    const withCookie = await four(api.app, { cookie });
    const sessionAsToken = await four(api.app, bearer(sessionSecret));
    const cookieAndBasic = await four(api.app, { cookie, ...bearer(sessionSecret) });
    for (const reply of [...anonymous, ...withCookie, ...sessionAsToken, ...cookieAndBasic]) {
      expect(reply.status, dumpWarnings(api)).toBe(401);
      expect(reply.www).toBe('Basic realm="nexus"');
    }
    const body = errorOf(await gitCall(api.app, `${BASE}/info/refs?service=git-upload-pack`));
    expect(body.code).toBe("auth_required");
  });

  it("令牌调我是谁、工程清单（user）、人员清单（admin）都是 401 auth_required（令牌只在 Git 端点上是凭据）", async () => {
    const root = await roots.fresh();
    const api = await boot({ db: database.db, projectsRoot: root });
    const alice = await signIn(database.db, api.app, "alice");
    const token = await createToken(api.app, alice.cookie, "laptop");
    for (const [path, method] of [
      ["/api/v1/auth/me", "GET"],
      ["/api/v1/projects", "GET"],
      ["/api/v1/users", "GET"],
      ["/api/v1/access-tokens", "POST"],
    ] as const) {
      for (const headers of [bearer(token.secret), basic(token.secret, "alice")]) {
        const reply = await call(api.app, path, {
          method,
          headers,
          ...(method === "POST" ? { body: { name: "x" } } : {}),
        });
        expect(reply.status, `${method} ${path}`).toBe(401);
        expect(reply.error?.code, `${method} ${path}`).toBe("auth_required");
      }
    }
  });
});

describe("不过来源校验（规格 GA-09）", () => {
  it(
    "带外域 Origin、带 Origin: null 各推一次：都成功；同一个 Origin 打 POST /api/v1/projects 仍 403 csrf_origin_mismatch",
    async () => {
      const root = await roots.fresh();
      const api = await boot({
        db: database.db,
        projectsRoot: root,
        publicOrigin: "https://nexus.example",
      });
      const alice = await signIn(database.db, api.app, "alice");
      const token = await createToken(api.app, alice.cookie, "laptop");
      createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
      const listener = await listenOnLoopback(api.app);
      const repo = join(root, "c1");
      try {
        const cloned = await gitHttp(["clone", "-q", listener.gitUrl("alpha"), repo], root, {
          secret: token.secret,
          work: root,
        });
        expect(cloned.code, cloned.stderr).toBe(0);
        for (const origin of ["https://evil.example", "null"]) {
          await gitHttp(["commit", "-q", "--allow-empty", "-m", `from ${origin}`], repo, {
            work: root,
          });
          const pushed = await gitHttp(["push", "-q", "origin", "main"], repo, {
            secret: token.secret,
            work: root,
            headers: [`Origin: ${origin}`],
          });
          expect(pushed.code, `${origin}：${pushed.stderr}\n${dumpWarnings(api)}`).toBe(0);
        }
        for (const origin of ["https://evil.example", "null"]) {
          const forged = await call(api.app, "/api/v1/projects", {
            method: "POST",
            cookie: alice.cookie,
            origin,
            body: { slug: "forged" },
          });
          expect(forged.status, origin).toBe(403);
          expect(forged.error?.code).toBe("csrf_origin_mismatch");
        }
      } finally {
        await listener.close();
      }
    },
    HEAVY,
  );
});

describe("看不见按不存在回（规格 GA-13）", () => {
  it("丙对存在的工程、不存在的短名、不合规则的短名各打四条：都是 404，去掉请求号后状态码、头、正文逐字相等；不带凭据打两个短名都是 401", async () => {
    const root = await roots.fresh();
    const api = await boot({ db: database.db, projectsRoot: root });
    const alice = await signIn(database.db, api.app, "alice");
    const carol = await signIn(database.db, api.app, "carol");
    const carols = await createToken(api.app, carol.cookie, "laptop");
    createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
    const shapes = await four(api.app, bearer(carols.secret));
    const missing = await four(api.app, bearer(carols.secret), "no-such-slug");
    const invalid = await four(api.app, bearer(carols.secret), "not_a_slug");
    expect(shapes).toEqual([
      { status: 404, type: "application/json", www: null },
      { status: 404, type: "application/json", www: null },
      { status: 404, type: "application/json", www: null },
      { status: 404, type: "application/json", www: null },
    ]);
    expect(missing).toEqual(shapes);
    expect(invalid).toEqual(shapes);
    // 正文逐字相等（都带请求号，去掉之后比）
    const bodies = [
      await gitCall(api.app, `${BASE}/info/refs?service=git-upload-pack`, {
        headers: bearer(carols.secret),
      }),
      await gitCall(api.app, "/git/no-such-slug.git/info/refs?service=git-upload-pack", {
        headers: bearer(carols.secret),
      }),
      await gitCall(api.app, "/git/Not_A_Slug.git/info/refs?service=git-upload-pack", {
        headers: bearer(carols.secret),
      }),
    ];
    expect(bodies[0]?.requestId).not.toBe(bodies[1]?.requestId);
    expect(
      new Set(bodies.map((reply) => reply.text.replace(/"requestId":"[^"]+"/u, '"requestId":"X"')))
        .size,
    ).toBe(1);
    expect(bodies[0]?.headers.get("content-type")).toBe("application/json");
    // 不带凭据：存在的短名和不存在的短名都是 401，一个样子
    const anonymous = [
      await gitCall(api.app, `${BASE}/info/refs?service=git-upload-pack`),
      await gitCall(api.app, "/git/no-such-slug.git/info/refs?service=git-upload-pack"),
    ];
    for (const reply of anonymous) {
      expect(reply.status).toBe(401);
      expect(reply.headers.get("www-authenticate")).toBe('Basic realm="nexus"');
      expect(errorOf(reply).code).toBe("auth_required");
    }
    expect(anonymous[0]?.text.replace(/"requestId":"[^"]+"/u, "")).toBe(
      anonymous[1]?.text.replace(/"requestId":"[^"]+"/u, ""),
    );
  });
});
