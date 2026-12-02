import { describe, expect, it } from "vitest";
import { TOKEN_CREATED, TOKEN_REVOKED } from "./events.ts";
import { createIdentityService } from "./service.ts";
import {
  createClock,
  createFakeEventLog,
  createFakeRepo,
  fakeDb,
  groupRow,
  T0,
  userRow,
} from "./testing/fake.ts";
import { hashToken } from "./tokens.ts";

/**
 * 访问令牌四个用例的单元测试（规格 GA-27 到 GA-32，2026-12-02）。不碰数据库。
 * 「原文只出现一次」「库里只有散列」在这里验形状；真库上的级联、唯一约束在 apps/api 的集成测试里。
 */

const TRACE = { ip: "203.0.113.7", traceId: "trace-1" };
const NO_TRACE = { ip: "203.0.113.7" };
// 口令散列约好是 hash:<口令>，本人改密那条用例才验得过旧口令（同 accounts.test.ts）。
const CURRENT = "current-password";
const ALICE = userRow({ passwordHash: `hash:${CURRENT}` });
const BOB = userRow({ id: "10000000-0000-4000-8000-000000000003", username: "bob" });
const CHIEF_ID = "10000000-0000-4000-8000-000000000002";

async function setup(users: ReturnType<typeof userRow>[] = [ALICE, BOB]) {
  const repo = createFakeRepo({ users });
  const eventLog = createFakeEventLog();
  const clock = createClock();
  const service = createIdentityService({
    db: fakeDb(),
    repo,
    eventLog,
    passwordMinLength: 8,
    now: clock.now,
    password: {
      hash: async (password) => `hash:${password}`,
      verify: async (stored, password) => stored === `hash:${password}`,
    },
  });
  return { service, repo, eventLog, clock };
}

describe("建访问令牌（规格 GA-27、GA-28）", () => {
  it("回原文和四个键的记录：原文带固定前缀、共 49 个字符；库里只有散列，上次用的时间为空", async () => {
    const { service, repo, eventLog } = await setup();
    const result = await service.createAccessToken({ ...TRACE, userId: ALICE.id, name: "laptop" });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("应当建成");
    expect(result.secret).toMatch(/^nexus_[A-Za-z0-9_-]{43}$/u);
    expect(result.secret).toHaveLength(49);
    expect(result.accessToken).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      name: "laptop",
      createdAt: T0.toISOString(),
      lastUsedAt: null,
    });
    const row = repo.state.accessTokens[0];
    expect(row).toMatchObject({
      userId: ALICE.id,
      name: "laptop",
      createdAt: T0,
      lastUsedAt: null,
      tokenHash: await hashToken(result.secret),
    });
    // 原文不落库：整行序列化之后找不到它
    expect(JSON.stringify(row)).not.toContain(result.secret);
    // 事件和插行在同一个执行者（事务）上：事件是在事务对象上发的，不是没开事务的 undefined
    expect(eventLog.emitted).toEqual([
      {
        type: TOKEN_CREATED,
        source: "identity",
        subject: result.accessToken.id,
        payload: { userId: ALICE.id, actorId: ALICE.id, name: "laptop" },
        occurredAt: T0.toISOString(),
        traceId: "trace-1",
      },
    ]);
    expect(eventLog.executors[0]).toBeDefined();
  });

  it("名字去掉首尾空白后存；不合规的名字回 invalid_name，什么都不写", async () => {
    const { service, repo, eventLog } = await setup();
    const trimmed = await service.createAccessToken({
      ...TRACE,
      userId: ALICE.id,
      name: "  台式机  ",
    });
    expect(trimmed.kind === "ok" && trimmed.accessToken.name).toBe("台式机");
    for (const name of ["", "   ", "a".repeat(65), "带\n换行"]) {
      expect(await service.createAccessToken({ ...TRACE, userId: ALICE.id, name }), name).toEqual({
        kind: "invalid_name",
      });
    }
    expect(repo.state.accessTokens).toHaveLength(1);
    expect(eventLog.emitted).toHaveLength(1);
  });

  it("连建一百个：原文两两不同，每个不少于 32 个字符", async () => {
    const { service } = await setup();
    const secrets = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const result = await service.createAccessToken({
        ...NO_TRACE,
        userId: ALICE.id,
        name: `t${String(i)}`,
      });
      if (result.kind !== "ok") throw new Error("应当建成");
      expect(result.secret.length).toBeGreaterThanOrEqual(32);
      secrets.add(result.secret);
    }
    expect(secrets.size).toBe(100);
  });
});

describe("清单（规格 GA-30）", () => {
  it("只回这个人的，新的在前", async () => {
    const { service, repo, clock } = await setup();
    const first = await service.createAccessToken({ ...NO_TRACE, userId: ALICE.id, name: "one" });
    clock.tick(1000);
    const second = await service.createAccessToken({ ...NO_TRACE, userId: ALICE.id, name: "two" });
    await service.createAccessToken({ ...NO_TRACE, userId: BOB.id, name: "bob-only" });
    const list = await service.listAccessTokens(ALICE.id);
    expect(list.map((token) => token.name)).toEqual(["two", "one"]);
    expect(repo.state.accessTokens).toHaveLength(3);
    expect(first.kind === "ok" && second.kind === "ok").toBe(true);
  });
});

describe("吊销（规格 GA-31）", () => {
  it("吊销自己的：删行、发一条事件；别人的或不存在的是 not_found，那个令牌不动", async () => {
    const { service, repo, eventLog } = await setup();
    const mine = await service.createAccessToken({ ...TRACE, userId: ALICE.id, name: "mine" });
    const bobs = await service.createAccessToken({ ...NO_TRACE, userId: BOB.id, name: "bobs" });
    if (mine.kind !== "ok" || bobs.kind !== "ok") throw new Error("应当建成");
    eventLog.emitted.length = 0;

    expect(
      await service.revokeAccessToken({
        ...TRACE,
        userId: ALICE.id,
        tokenId: bobs.accessToken.id,
      }),
    ).toEqual({ kind: "not_found" });
    expect(
      await service.revokeAccessToken({
        ...TRACE,
        userId: ALICE.id,
        tokenId: "40000000-0000-4000-8000-0000000000ff",
      }),
    ).toEqual({ kind: "not_found" });
    expect(repo.state.accessTokens).toHaveLength(2);
    expect(eventLog.emitted).toEqual([]);

    expect(
      await service.revokeAccessToken({
        ...TRACE,
        userId: ALICE.id,
        tokenId: mine.accessToken.id,
      }),
    ).toEqual({ kind: "ok" });
    expect(repo.state.accessTokens.map((token) => token.name)).toEqual(["bobs"]);
    expect(eventLog.emitted).toEqual([
      {
        type: TOKEN_REVOKED,
        source: "identity",
        subject: mine.accessToken.id,
        payload: { userId: ALICE.id, actorId: ALICE.id, name: "mine" },
        occurredAt: T0.toISOString(),
        traceId: "trace-1",
      },
    ]);
  });
});

describe("认证（规格 GA-10、GA-32）", () => {
  it("原文换成人和组、令牌编号，顺手记上次使用的时间；不写事件", async () => {
    const { service, repo, eventLog, clock } = await setup();
    const group = groupRow();
    repo.state.groups.push(group);
    repo.state.members.push({ groupId: group.id, userId: ALICE.id });
    const created = await service.createAccessToken({ ...NO_TRACE, userId: ALICE.id, name: "cli" });
    if (created.kind !== "ok") throw new Error("应当建成");
    eventLog.emitted.length = 0;

    clock.tick(10 * 60 * 1000);
    const at10 = new Date(T0.getTime() + 10 * 60 * 1000);
    expect(await service.authenticateAccessToken(created.secret)).toEqual({
      user: { id: ALICE.id, username: "alice", displayName: "alice", isAdmin: false },
      groupIds: [group.id],
      tokenId: created.accessToken.id,
    });
    expect(repo.state.accessTokens[0]?.lastUsedAt).toEqual(at10);
    expect(eventLog.emitted).toEqual([]);

    // 清单里看得到上次使用的时间
    expect((await service.listAccessTokens(ALICE.id))[0]?.lastUsedAt).toEqual(at10.toISOString());
  });

  it("原文对不上、令牌吊销了、账号停用了：都回 undefined", async () => {
    const { service, repo } = await setup();
    const a = await service.createAccessToken({ ...NO_TRACE, userId: ALICE.id, name: "a" });
    const b = await service.createAccessToken({ ...NO_TRACE, userId: BOB.id, name: "b" });
    if (a.kind !== "ok" || b.kind !== "ok") throw new Error("应当建成");
    expect(await service.authenticateAccessToken("nexus_" + "x".repeat(43))).toBeUndefined();
    await service.revokeAccessToken({ ...NO_TRACE, userId: ALICE.id, tokenId: a.accessToken.id });
    expect(await service.authenticateAccessToken(a.secret)).toBeUndefined();
    const bob = repo.state.users.find((user) => user.id === BOB.id);
    if (bob) bob.disabledAt = T0;
    expect(await service.authenticateAccessToken(b.secret)).toBeUndefined();
  });
});

describe("凭据被收回的三个入口（编排者裁决 2、3）", () => {
  async function withTokens() {
    const chief = userRow({ id: CHIEF_ID, username: "chief", isAdmin: true });
    const stage = await setup([chief, ALICE, BOB]);
    await stage.service.createAccessToken({ ...NO_TRACE, userId: BOB.id, name: "b1" });
    await stage.service.createAccessToken({ ...NO_TRACE, userId: BOB.id, name: "b2" });
    await stage.service.createAccessToken({ ...NO_TRACE, userId: CHIEF_ID, name: "c1" });
    stage.eventLog.emitted.length = 0;
    return stage;
  }

  it("管理员重置口令：删光这个账号的令牌，每个令牌一条 token.revoked，actorId 是管理员", async () => {
    const { service, repo, eventLog } = await withTokens();
    expect(
      await service.resetAccountPassword({
        ...TRACE,
        operatorId: CHIEF_ID,
        userId: BOB.id,
        newPassword: "brand-new-password",
      }),
    ).toEqual({ kind: "ok", revokedSessions: 0 });
    expect(repo.state.accessTokens.map((token) => token.name)).toEqual(["c1"]);
    expect(eventLog.emitted.map((event) => [event.type, event.payload])).toEqual([
      [
        "identity.token.revoked",
        { userId: BOB.id, actorId: CHIEF_ID, name: expect.stringMatching(/^b[12]$/u) },
      ],
      [
        "identity.token.revoked",
        { userId: BOB.id, actorId: CHIEF_ID, name: expect.stringMatching(/^b[12]$/u) },
      ],
      ["identity.user.password.reset", expect.anything()],
    ]);
    expect(eventLog.emitted.map((event) => event.traceId)).toEqual([
      "trace-1",
      "trace-1",
      "trace-1",
    ]);
  });

  it("停用：删光令牌，每个令牌一条 token.revoked；再启用不恢复", async () => {
    const { service, repo, eventLog } = await withTokens();
    expect(
      await service.setAccountDisabled({
        ...TRACE,
        operatorId: CHIEF_ID,
        userId: BOB.id,
        disabled: true,
      }),
    ).toMatchObject({ kind: "ok" });
    expect(repo.state.accessTokens.map((token) => token.name)).toEqual(["c1"]);
    expect(eventLog.emitted.filter((event) => event.type === TOKEN_REVOKED)).toHaveLength(2);
    expect(
      await service.setAccountDisabled({
        ...TRACE,
        operatorId: CHIEF_ID,
        userId: BOB.id,
        disabled: false,
      }),
    ).toMatchObject({
      kind: "ok",
    });
    expect(repo.state.accessTokens.map((token) => token.name)).toEqual(["c1"]);
  });

  it("已是停用状态的账号再停用：什么都不动；本人的改密不动令牌", async () => {
    const { service, repo, eventLog, clock } = await withTokens();
    const disabled = repo.state.users.find((user) => user.id === BOB.id);
    if (disabled) disabled.disabledAt = T0;
    expect(
      await service.setAccountDisabled({
        ...TRACE,
        operatorId: CHIEF_ID,
        userId: BOB.id,
        disabled: true,
      }),
    ).toMatchObject({ kind: "no_change" });
    expect(repo.state.accessTokens).toHaveLength(3);
    expect(eventLog.emitted).toEqual([]);

    // 本人改密：会话吊销，令牌不动
    await repo.sessions.insert(fakeDb(), {
      id: "20000000-0000-4000-8000-000000000001",
      userId: ALICE.id,
      tokenHash: await hashToken("token-a"),
      createdAt: T0,
      lastSeenAt: T0,
      expiresAt: new Date(T0.getTime() + 20 * 24 * 60 * 60 * 1000),
    });
    await service.createAccessToken({ ...NO_TRACE, userId: ALICE.id, name: "a1" });
    const changed = await service.changePassword({
      ...TRACE,
      token: "token-a",
      currentPassword: CURRENT,
      newPassword: "brand-new-password",
    });
    expect(changed.kind).toBe("ok");
    expect(repo.state.accessTokens.map((token) => token.name).sort()).toEqual([
      "a1",
      "b1",
      "b2",
      "c1",
    ]);
    expect(clock.now()).toEqual(T0);
  });

  it("置停用位的用例（I-29）：也删光令牌，不发事件", async () => {
    const { service, repo, eventLog } = await withTokens();
    await service.setDisabled(BOB.id, true);
    expect(repo.state.accessTokens.map((token) => token.name)).toEqual(["c1"]);
    expect(eventLog.emitted).toEqual([]);
  });
});
