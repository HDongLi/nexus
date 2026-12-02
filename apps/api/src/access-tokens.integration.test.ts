import type { DatabaseHandle } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  clearTokens,
  createToken,
  errorOf,
  gitCall,
  gitHttp,
  hashOf,
  listenOnLoopback,
  tokenRows,
  TOKENS,
  type Token,
} from "./testing/git-stage.ts";
import {
  boot,
  call,
  clock,
  createTestDatabase,
  dumpWarnings,
  identityEvents,
  T0,
  type TestApp,
} from "./testing/kit.ts";
import { PEOPLE } from "./testing/people.ts";
import {
  actors,
  clearProjects,
  createdId,
  create,
  HEAVY,
  projectRoots,
  signIn,
  stage,
  type Roots,
} from "./testing/projects.ts";

/**
 * 访问令牌的三条路由和它的用例（规格 GA-10、GA-11、GA-26 到 GA-32，2026-12-02）：内存库 → 真迁移 → 真路由 → 真 cookie。
 * 断言库就直接查表；在 Git 端点上用令牌的那几条对着真监听起真的 git。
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
  await clearTokens(database.db);
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MINUTE = 60 * 1000;
const REFS = "/git/alpha.git/info/refs?service=git-upload-pack";

const listTokens = (app: TestApp["app"], cookie: string, requestId?: string) =>
  call(app, TOKENS.list, { cookie, ...(requestId === undefined ? {} : { requestId }) });

/** 清单回应里每条的编号和名字：次序就是回应的次序。 */
const tokenList = (reply: Awaited<ReturnType<typeof call>>): Array<[string, string]> =>
  (reply.body as { accessTokens: { id: string; name: string }[] }).accessTokens.map((t) => [
    t.id,
    t.name,
  ]);

/** 打一次引用清单：正文是 Git 的二进制，不走 call()。 */
const refs = (app: TestApp["app"], secret: string) =>
  gitCall(app, REFS, { headers: { authorization: `Bearer ${secret}` } });

describe("形状不合（规格 GA-26）", () => {
  it("缺 name、带 userId、tokenId 不是 UUID 各回 400 invalid_request；令牌数、事件数不变", async () => {
    const root = await roots.fresh();
    const { api, alice } = await stage(database.db, root);
    const rows = (await tokenRows(database.db)).length;
    const events = (await identityEvents(database.db)).length;
    const missing = await call(api.app, TOKENS.list, {
      method: "POST",
      cookie: alice.cookie,
      body: {},
    });
    const extra = await call(api.app, TOKENS.list, {
      method: "POST",
      cookie: alice.cookie,
      body: { name: "x", userId: alice.user.id },
    });
    const badId = await call(api.app, `${TOKENS.list}/not-a-uuid`, {
      method: "DELETE",
      cookie: alice.cookie,
    });
    for (const reply of [missing, extra, badId]) {
      expect(reply.status, dumpWarnings(api)).toBe(400);
      expect(reply.error?.code).toBe("invalid_request");
    }
    expect(await tokenRows(database.db)).toHaveLength(rows);
    expect(await identityEvents(database.db)).toHaveLength(events);
  });
});

describe("建令牌（规格 GA-27、GA-28）", () => {
  it("201 里带原文和四个键的记录；读表没有一行含原文，有一行的散列等于原文的散列；建的时间如实，上次用的时间为空", async () => {
    const root = await roots.fresh();
    const time = clock();
    const api = await boot({ db: database.db, clock: time, projectsRoot: root });
    const alice = await signIn(database.db, api.app, "alice");
    const reply = await call(api.app, TOKENS.list, {
      method: "POST",
      cookie: alice.cookie,
      body: { name: "laptop" },
      requestId: "r-create",
    });
    expect(reply.status, dumpWarnings(api)).toBe(201);
    const body = reply.body as { accessToken: Record<string, unknown>; secret: string };
    expect(Object.keys(body.accessToken).sort()).toEqual(["createdAt", "id", "lastUsedAt", "name"]);
    expect(body.secret).toMatch(/^nexus_[A-Za-z0-9_-]{43}$/u);
    expect(body.accessToken.id).toEqual(expect.stringMatching(UUID));
    expect(body.accessToken.name).toBe("laptop");
    expect(body.accessToken.lastUsedAt).toBeNull();
    expect(body.accessToken.createdAt).toBe(T0.toISOString());
    const rows = await tokenRows(database.db);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(body.secret);
    expect(rows[0]?.token_hash).toBe(hashOf(body.secret));
    expect(rows[0]?.user_id).toBe(alice.user.id);
    expect(rows[0]?.created_at).toEqual(T0);
    expect(rows[0]?.last_used_at).toBeNull();
    // 事件带这次请求的请求号（事件和写入同一个事务那一层在 access-tokens-events 里验）
    const events = await identityEvents(database.db, "identity.token.created");
    expect(events).toHaveLength(1);
    expect(events[0]?.trace_id).toBe(reply.requestId);
    expect(events[0]?.trace_id).toBe("r-create");
    expect(events[0]?.payload).toEqual({
      userId: alice.user.id,
      actorId: alice.user.id,
      name: "laptop",
    });
  });

  it("首尾带空白建令牌，读表是去掉空白后的值；同名建两个：两个 201，编号不同", async () => {
    const root = await roots.fresh();
    const { api, alice } = await stage(database.db, root);
    for (const name of ["  work laptop  ", "work laptop"]) {
      const reply = await call(api.app, TOKENS.list, {
        method: "POST",
        cookie: alice.cookie,
        body: { name },
      });
      expect(reply.status, dumpWarnings(api)).toBe(201);
    }
    const rows = await tokenRows(database.db);
    expect(rows.map((row) => row.name)).toEqual(["work laptop", "work laptop"]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
  });

  it("连建一百个：原文两两不同，每个不少于 32 个字符", async () => {
    const root = await roots.fresh();
    const { api, alice } = await stage(database.db, root);
    const secrets = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const reply = await call(api.app, TOKENS.list, {
        method: "POST",
        cookie: alice.cookie,
        body: { name: `t${String(i)}` },
      });
      expect(reply.status).toBe(201);
      secrets.add((reply.body as { secret: string }).secret);
    }
    expect(secrets.size).toBe(100);
    for (const secret of secrets) expect(secret.length).toBeGreaterThanOrEqual(32);
    expect(
      (await tokenRows(database.db)).filter((row) => row.user_id === alice.user.id),
    ).toHaveLength(100);
  });
});

describe("只显示一次、清单只回自己的（规格 GA-29、GA-30）", () => {
  it("甲建两个、乙一个、管理员一个：各人的清单只有自己的、新的在前；清单和吊销的响应不含原文，三条路由的响应都不含库里的散列串", async () => {
    const root = await roots.fresh();
    // 时钟要走着：stage 的时钟停着，两个令牌建的时间一样，清单的次序就看不出「新的在前」。
    const time = clock();
    const api = await boot({ db: database.db, clock: time, projectsRoot: root });
    const { alice, bob, chief } = await actors(database.db, api.app);
    const created: Token[] = [];
    for (const [cookie, name] of [
      [alice.cookie, "a1"],
      [alice.cookie, "a2"],
      [bob.cookie, "b1"],
      [chief.cookie, "c1"],
    ] as const) {
      created.push(await createToken(api.app, cookie, name));
      time.tick(1000);
    }
    const aliceList = await listTokens(api.app, alice.cookie);
    const bobList = await listTokens(api.app, bob.cookie);
    const chiefList = await listTokens(api.app, chief.cookie);
    const [a1, a2, b1, c1] = created;
    expect(tokenList(aliceList)).toEqual([
      [a2?.id, "a2"],
      [a1?.id, "a1"],
    ]);
    expect(tokenList(bobList)).toEqual([[b1?.id, "b1"]]);
    expect(tokenList(chiefList)).toEqual([[c1?.id, "c1"]]);
    // 清单每条恰好四个键
    const first = (aliceList.body as { accessTokens: Array<Record<string, unknown>> })
      .accessTokens[0];
    expect(Object.keys(first ?? {}).sort()).toEqual(["createdAt", "id", "lastUsedAt", "name"]);
    const revoke = await call(api.app, TOKENS.member(a2?.id ?? ""), {
      method: "DELETE",
      cookie: alice.cookie,
    });
    expect(revoke.status).toBe(200);
    const hashes = (await tokenRows(database.db)).map((row) => row.token_hash);
    for (const reply of [aliceList, bobList, chiefList, revoke]) {
      const text = JSON.stringify(reply.body);
      for (const token of created) expect(text).not.toContain(token.secret);
      for (const hash of hashes) expect(text).not.toContain(hash);
    }
  });
});

describe("吊销（规格 GA-10、GA-31）", () => {
  it("甲吊销自己的：200，清单少一条，事件一条，traceId 等于响应头；吊销后下一个 Git 请求 401", async () => {
    const root = await roots.fresh();
    const { api, alice } = await stage(database.db, root);
    createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
    const token = await createToken(api.app, alice.cookie, "mine");
    expect((await refs(api.app, token.secret)).status).toBe(200);
    const revoked = await call(api.app, TOKENS.member(token.id), {
      method: "DELETE",
      cookie: alice.cookie,
      requestId: "r-revoke",
    });
    expect(revoked.status, dumpWarnings(api)).toBe(200);
    expect(revoked.body).toEqual({ ok: true });
    expect(await listTokens(api.app, alice.cookie)).toMatchObject({ body: { accessTokens: [] } });
    const events = await identityEvents(database.db, "identity.token.revoked");
    expect(events).toHaveLength(1);
    expect(events[0]?.trace_id).toBe(revoked.requestId);
    expect(events[0]?.trace_id).toBe("r-revoke");
    expect(events[0]?.subject).toBe(token.id);
    const after = await refs(api.app, token.secret);
    expect(after.status).toBe(401);
    expect(errorOf(after).code).toBe("auth_required");
    expect(after.headers.get("www-authenticate")).toBe('Basic realm="nexus"');
  });

  it("甲吊销乙的：404 not_found，乙的清单不变，事件数不变；乙的令牌照常能用", async () => {
    const root = await roots.fresh();
    const { api, alice, bob } = await stage(database.db, root);
    createdId(await create(api.app, bob.cookie, { slug: "alpha" }));
    const bobs = await createToken(api.app, bob.cookie, "bobs");
    const events = (await identityEvents(database.db)).length;
    const reply = await call(api.app, TOKENS.member(bobs.id), {
      method: "DELETE",
      cookie: alice.cookie,
    });
    expect(reply.status).toBe(404);
    expect(reply.error?.code).toBe("not_found");
    expect(tokenList(await listTokens(api.app, bob.cookie))).toEqual([[bobs.id, "bobs"]]);
    expect(await identityEvents(database.db)).toHaveLength(events);
    expect((await refs(api.app, bobs.secret)).status).toBe(200);
  });
});

describe("停用、删号（规格 GA-10、GA-11）", () => {
  it("乙的令牌能用；管理员停用乙后 401；再启用仍 401（再启用不恢复）", async () => {
    const root = await roots.fresh();
    const { api, bob, chief } = await stage(database.db, root);
    // 工程是乙自己建的：乙看得见，令牌在停用之前能用。
    createdId(await create(api.app, bob.cookie, { slug: "alpha" }));
    const bobs = await createToken(api.app, bob.cookie, "bobs");
    expect((await refs(api.app, bobs.secret)).status).toBe(200);
    const disable = await call(api.app, PEOPLE.disable(bob.user.id), {
      method: "POST",
      cookie: chief.cookie,
    });
    expect(disable.status, dumpWarnings(api)).toBe(200);
    expect((await refs(api.app, bobs.secret)).status).toBe(401);
    expect((await tokenRows(database.db)).map((row) => row.id)).not.toContain(bobs.id);
    const enable = await call(api.app, PEOPLE.enable(bob.user.id), {
      method: "POST",
      cookie: chief.cookie,
    });
    expect(enable.status).toBe(200);
    expect((await refs(api.app, bobs.secret)).status).toBe(401);
  });

  it("删号带走令牌：没建过工程的账号有一个令牌，删号后读表没有他的令牌行，旧令牌 401", async () => {
    const root = await roots.fresh();
    const { api, chief } = await stage(database.db, root);
    createdId(await create(api.app, chief.cookie, { slug: "alpha" }));
    const dana = await signIn(database.db, api.app, "dana");
    const token = await createToken(api.app, dana.cookie, "danas");
    expect(
      (await tokenRows(database.db)).filter((row) => row.user_id === dana.user.id),
    ).toHaveLength(1);
    const removed = await call(api.app, PEOPLE.user(dana.user.id), {
      method: "DELETE",
      cookie: chief.cookie,
    });
    expect(removed.status, dumpWarnings(api)).toBe(200);
    expect((await tokenRows(database.db)).filter((row) => row.user_id === dana.user.id)).toEqual(
      [],
    );
    const hit = await refs(api.app, token.secret);
    expect(hit.status).toBe(401);
    expect(errorOf(hit).code).toBe("auth_required");
  });
});

describe("上次用的时间（规格 GA-32）", () => {
  it(
    "新建的是 null；拨到第 10 分钟克隆一次后是第 10 分钟；拨到第 30 分钟推一次会被 Git 拒的推送后是第 30 分钟",
    async () => {
      const work = await roots.fresh();
      const time = clock();
      const api = await boot({ db: database.db, clock: time, projectsRoot: work });
      const alice = await signIn(database.db, api.app, "alice");
      createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
      const token = await createToken(api.app, alice.cookie, "cli");
      const lastUsed = async (): Promise<string | null> => {
        const list = await listTokens(api.app, alice.cookie);
        return (
          (
            list.body as { accessTokens: { id: string; lastUsedAt: string | null }[] }
          ).accessTokens.find((item) => item.id === token.id)?.lastUsedAt ?? null
        );
      };
      expect(await lastUsed()).toBeNull();
      const listener = await listenOnLoopback(api.app);
      try {
        time.tick(10 * MINUTE);
        const cloned = await gitHttp(
          ["clone", "-q", listener.gitUrl("alpha"), join(work, "c1")],
          work,
          { secret: token.secret, work },
        );
        expect(cloned.code, cloned.stderr).toBe(0);
        expect(await lastUsed()).toBe(new Date(T0.getTime() + 10 * MINUTE).toISOString());

        // 第 30 分钟：先推一个提交，再把本地改写成非快进，推第二次 Git 拒（HTTP 照样 200），令牌照样算用过
        time.tick(20 * MINUTE);
        const repo = join(work, "c1");
        const commit = (message: string) =>
          gitHttp(["commit", "-q", "--allow-empty", "-m", message], repo, { work });
        await commit("a");
        const pushed = await gitHttp(["push", "-q", "origin", "main"], repo, {
          secret: token.secret,
          work,
        });
        expect(pushed.code, pushed.stderr).toBe(0);
        await gitHttp(["reset", "-q", "--hard", "HEAD~1"], repo, { work });
        await commit("b");
        const rejected = await gitHttp(["push", "-q", "origin", "main"], repo, {
          secret: token.secret,
          work,
        });
        expect(rejected.code).not.toBe(0);
        expect(rejected.stderr).toMatch(/rejected|non-fast-forward/u);
        expect(await lastUsed()).toBe(new Date(T0.getTime() + 30 * MINUTE).toISOString());
      } finally {
        await listener.close();
      }
    },
    HEAVY,
  );
});
