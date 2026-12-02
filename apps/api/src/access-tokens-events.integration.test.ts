import type { DatabaseHandle } from "@nexus/db";
import { createIdentityRepo, type IdentityRepo } from "@nexus/identity";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearTokens, createToken, hashOf, tokenRows, TOKENS } from "./testing/git-stage.ts";
import {
  boot,
  call,
  createTestDatabase,
  identityEvents,
  loginAs,
  seedUser,
} from "./testing/kit.ts";
import { PEOPLE, PASSWORD } from "./testing/people.ts";
import { clearProjects, projectRoots, signIn, stage, type Roots } from "./testing/projects.ts";

/**
 * 访问令牌的两个事件（规格 GA-23、GA-24，2026-12-02）：和写入同一个事务；事件和日志里没有原文和散列。
 * 吊销的事件并入 GA-31 的那条在 access-tokens.integration.test.ts；这里管管理员重置口令顺带吊销的那几条。
 * 重置口令、改密会换掉那个账号的口令和会话，所以这几条用专门的账号，不动甲、乙和管理员那三份登录。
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

const tokenEvents = () =>
  identityEvents(database.db).then((events) =>
    events.filter((event) => event.type.startsWith("identity.token.")),
  );

describe("事件和写入同一个事务（规格 GA-23）", () => {
  it("建令牌后事件表多一条 identity.token.created，traceId 等于响应头的请求号", async () => {
    const root = await roots.fresh();
    const { api, alice } = await stage(database.db, root);
    const created = await call(api.app, TOKENS.list, {
      method: "POST",
      cookie: alice.cookie,
      body: { name: "laptop" },
      requestId: "r-1",
    });
    expect(created.status).toBe(201);
    const events = await tokenEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("identity.token.created");
    expect(events[0]?.source).toBe("identity");
    expect(events[0]?.trace_id).toBe(created.requestId);
    expect(events[0]?.subject).toBe(
      (created.body as { accessToken: { id: string } }).accessToken.id,
    );
    expect(Object.keys(events[0]?.payload ?? {}).sort()).toEqual(["actorId", "name", "userId"]);
  });

  it("仓储在写入之后抛错：回滚后令牌表和事件表都没有新行；换回真仓储同样的操作能成", async () => {
    const root = await roots.fresh();
    const real = createIdentityRepo();
    const broken = await boot({ db: database.db, repo: explodeAfter(real), projectsRoot: root });
    await seedUser(database.db, { username: "erin", password: PASSWORD });
    const { cookie } = await loginAs(broken.app, "erin", PASSWORD);
    const reply = await call(broken.app, TOKENS.list, {
      method: "POST",
      cookie,
      body: { name: "laptop" },
    });
    expect(reply.status).toBe(500);
    expect(reply.error?.code).toBe("internal_error");
    expect(await tokenRows(database.db)).toEqual([]);
    expect(await tokenEvents()).toEqual([]);
    expect(broken.log.entries().some((entry) => entry.msg === "请求处理失败")).toBe(true);

    const sane = await boot({ db: database.db, repo: real, projectsRoot: root });
    const ok = await call(sane.app, TOKENS.list, {
      method: "POST",
      cookie,
      body: { name: "laptop" },
    });
    expect(ok.status).toBe(201);
    expect(await tokenRows(database.db)).toHaveLength(1);
    expect(await tokenEvents()).toHaveLength(1);
  });
});

describe("凭据被收回的三个入口（编排者裁决 2、3）", () => {
  it("管理员重置口令：删光这个账号的令牌，每个令牌一条 identity.token.revoked，actorId 是管理员、traceId 是这次请求的", async () => {
    const root = await roots.fresh();
    const { api, chief } = await stage(database.db, root);
    const hank = await signIn(database.db, api.app, "hank");
    await createToken(api.app, hank.cookie, "h1");
    await createToken(api.app, hank.cookie, "h2");
    const reset = await call(api.app, PEOPLE.password(hank.user.id), {
      method: "POST",
      cookie: chief.cookie,
      body: { newPassword: "brand-new-password" },
      requestId: "r-reset",
    });
    expect(reset.status).toBe(200);
    expect(await tokenRows(database.db)).toEqual([]);
    const revoked = await identityEvents(database.db, "identity.token.revoked");
    expect(revoked).toHaveLength(2);
    for (const event of revoked) {
      expect(event.source).toBe("identity");
      expect(event.trace_id).toBe("r-reset");
      expect(event.payload).toEqual({
        userId: hank.user.id,
        actorId: chief.user.id,
        name: expect.stringMatching(/^h[12]$/u),
      });
    }
  });

  it("本人改密不动令牌：会话照旧吊销，令牌还在，不发 token.revoked", async () => {
    const root = await roots.fresh();
    const { api } = await stage(database.db, root);
    const grace = await signIn(database.db, api.app, "grace");
    await createToken(api.app, grace.cookie, "g1");
    const changed = await call(api.app, "/api/v1/auth/password", {
      method: "POST",
      cookie: grace.cookie,
      body: { currentPassword: PASSWORD, newPassword: "grace-new-password" },
    });
    expect(changed.status).toBe(200);
    expect((await tokenRows(database.db)).map((row) => row.name)).toEqual(["g1"]);
    expect(await identityEvents(database.db, "identity.token.revoked")).toEqual([]);
  });
});

describe("日志和事件不带令牌（规格 GA-24）", () => {
  it("建令牌、列清单、吊销之后：日志行不含原文和散列串；每个事件序列化后不含原文、散列串、仓库根目录", async () => {
    const root = await roots.fresh();
    const { api } = await stage(database.db, root);
    const ivy = await signIn(database.db, api.app, "ivy");
    const created = await call(api.app, TOKENS.list, {
      method: "POST",
      cookie: ivy.cookie,
      body: { name: "laptop" },
    });
    expect(created.status).toBe(201);
    const secret = (created.body as { secret: string }).secret;
    const id = (created.body as { accessToken: { id: string } }).accessToken.id;
    await call(api.app, TOKENS.list, { cookie: ivy.cookie });
    const revoked = await call(api.app, TOKENS.member(id), {
      method: "DELETE",
      cookie: ivy.cookie,
    });
    expect(revoked.status).toBe(200);
    const hash = hashOf(secret);
    const logs = JSON.stringify(api.log.entries());
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain(hash);
    // 请求照常留痕（登录那一条是建账号时打的，不在内）
    expect(
      api.log
        .entries()
        .filter((entry) => entry.msg === "request")
        .map((entry) => String(entry.path))
        .filter((path) => path.startsWith(TOKENS.list)),
    ).toEqual([TOKENS.list, TOKENS.list, TOKENS.member(id)]);
    const serialized = JSON.stringify(await tokenEvents());
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(hash);
    for (const form of [root, root.split("\\").join("/")])
      expect(serialized, form).not.toContain(form);
  });
});

/** 真仓储外面套一层：令牌那一行照常写进去，写完就抛。 */
function explodeAfter(real: IdentityRepo): IdentityRepo {
  const insert = real.accessTokens.insert;
  return {
    ...real,
    accessTokens: {
      ...real.accessTokens,
      async insert(...args: Parameters<typeof insert>) {
        await insert(...args);
        throw new Error("写入之后磁盘满了");
      },
    },
  };
}
