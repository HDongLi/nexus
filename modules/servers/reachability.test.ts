import { describe, expect, it } from "vitest";
import { ExecutorError, type Executor } from "./executor.ts";
import { SERVER_REACHABLE, SERVER_UNREACHABLE } from "./events.ts";
import { FAKE_STDERR, FAKE_STDOUT } from "./testing/fake-executor.ts";
import { createHarness, registered } from "./testing/fake-repo.ts";

/**
 * 验证连接、记一次探测结果、验活一轮的骨架（规格 RL-20、RL-21、RL-60），不碰数据库。
 * 执行器的原始输出只进日志、不回接口；一台出错只影响这一台；关停不改任何服务器的状态。
 */

const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ACTOR = U(1);
const OK = { user: "deploy", host: "app.example", port: 22 };
const BAD_KEY = { user: "deploy", host: "badkey.example", port: 22 };
const UNREACHABLE = { user: "deploy", host: "unreachable.example", port: 22 };
const HANG = { user: "deploy", host: "hang.example", port: 22 };
/** 另一台：探在途时把档案整体换成它（审查 D-01）。 */
const OTHER = { user: "ops", host: "other.example", port: 2222 };

/** 让已经排队的异步步骤都跑到各自卡住的地方（这里的桩都是立刻落定的，隔一个宏任务就够）。 */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function withProfile(
  h: ReturnType<typeof createHarness>,
  connection: typeof OK,
  name = "prod",
) {
  const server = await registered(h, { name });
  const set = await h.module.service.setSettings(ACTOR, server.id, { connection, appRoot: "" });
  expect(set.kind).toBe("ok");
  return server;
}

describe("验证连接（规格 RL-20）", () => {
  it("服务器不在：not_found", async () => {
    const h = createHarness();
    expect(await h.module.service.verify(ACTOR, U(99))).toEqual({ kind: "not_found" });
    expect(h.fake.calls).toEqual([]);
  });

  it("没配档案、平台没配钥匙：各回 unconfigured，不起执行器", async () => {
    const h = createHarness();
    const bare = await registered(h);
    expect(await h.module.service.verify(ACTOR, bare.id)).toEqual({ kind: "unconfigured" });
    const unconfigured = createHarness({
      executor: () => ({
        configured: false,
        run: () => Promise.reject(new Error("不该调")),
        upload: () => Promise.reject(new Error("验活和验证连接不传文件")),
        download: () => Promise.reject(new Error("验活和验证连接不取文件")),
      }),
    });
    const copied = await registered(unconfigured);
    await unconfigured.module.service.setSettings(ACTOR, copied.id, {
      connection: OK,
      appRoot: "",
    });
    expect(await unconfigured.module.service.verify(ACTOR, copied.id)).toEqual({
      kind: "unconfigured",
    });
    expect(h.fake.calls).toEqual([]);
  });

  it("通了：latencyMs 取自注入的单调时钟、是非负整数；验活记成 ok、两个时刻都写；unknown 变 ok 不发事件", async () => {
    const h = createHarness();
    const server = await withProfile(h, OK);
    h.mono.value = 5_000;
    h.mono.step = 237;
    const result = await h.module.service.verify(ACTOR, server.id, "trace-1");
    expect(result).toEqual({ kind: "ok", latencyMs: 237 });
    expect(h.fake.calls).toEqual([{ host: OK.host, command: ["true"], at: h.clock.now() }]);
    expect(h.repo.rows[0]).toMatchObject({
      reachability: "ok",
      reachabilityCheckedAt: h.clock.now(),
      lastReachableAt: h.clock.now(),
    });
    expect(h.events.map((event) => event.type)).toEqual([
      "servers.server.created",
      "servers.server.updated",
    ]);
    expect(h.log.at(-1)).toMatchObject({
      level: "debug",
      info: { serverId: server.id, requestId: "trace-1", stdout: FAKE_STDOUT, exitCode: 0 },
    });
  });

  it("认不过钥匙：ok 假、reason 含「钥匙」、不带标准错误原文；验活记成 unreachable；原文进日志", async () => {
    const h = createHarness();
    const server = await withProfile(h, BAD_KEY);
    const result = await h.module.service.verify(ACTOR, server.id, "trace-2");
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.reason).toContain("钥匙");
    expect(result.reason).not.toContain("Permission denied");
    expect(h.repo.rows[0]).toMatchObject({ reachability: "unreachable", lastReachableAt: null });
    expect(h.log.at(-1)).toMatchObject({
      level: "warn",
      info: {
        serverId: server.id,
        requestId: "trace-2",
        stderr: FAKE_STDERR.authRejected(BAD_KEY),
        exitCode: 255,
      },
    });
  });

  it.each([
    ["解析不出", "nohost.example", "解析不出"],
    ["主机密钥变了", "hostkey.example", "主机身份"],
    ["远端命令失败", "fails.example", "没有跑成"],
  ] as const)("%s：%s → reason 是一句人话", async (_label, host, word) => {
    const h = createHarness();
    const target = { user: "deploy", host, port: 22 };
    const server = await withProfile(h, target);
    if (host === "hostkey.example") h.fake.script.push({ host, outcome: "host_key_mismatch" });
    if (host === "fails.example")
      h.fake.script.push({ host, outcome: { kind: "fail", stderr: "/srv/secret/path: boom" } });
    const result = await h.module.service.verify(ACTOR, server.id);
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.reason).toContain(word);
    expect(result.reason).not.toContain("/srv/secret");
  });

  it("挂起：到 10 秒按超时回「10 秒内没有回应」，记成 unreachable", async () => {
    const h = createHarness();
    const server = await withProfile(h, HANG);
    // 验活约着的定时器不算在内：只数这只挂起的命令自己的。
    const base = h.timers.pendingCount();
    const pending = h.module.service.verify(ACTOR, server.id);
    await settle();
    expect(h.timers.pendingCount(), "挂起的命令登记了一只超时定时器").toBe(base + 1);
    h.clock.tick(9_999);
    expect(h.repo.rows[0]?.reachability).toBe("unknown");
    h.clock.tick(1);
    const result = await pending;
    expect(result).toEqual({ kind: "failed", reason: "10 秒内没有回应" });
    expect(h.repo.rows[0]?.reachability).toBe("unreachable");
    expect(h.timers.pendingCount()).toBe(base);
  });

  it("翻转才发事件：通 → 认不过钥匙发 unreachable，再通发 reachable；带请求号、不带操作者", async () => {
    const h = createHarness();
    const server = await withProfile(h, OK);
    expect((await h.module.service.verify(ACTOR, server.id, "t1")).kind).toBe("ok");
    expect((await h.module.service.verify(ACTOR, server.id, "t1")).kind).toBe("ok");
    expect(
      h.events.filter(
        (event) => event.type === SERVER_REACHABLE || event.type === SERVER_UNREACHABLE,
      ),
    ).toEqual([]);
    h.fake.script.push({ host: OK.host, outcome: "auth_rejected" });
    expect((await h.module.service.verify(ACTOR, server.id, "t2")).kind).toBe("failed");
    expect(h.events.at(-1)).toMatchObject({
      type: SERVER_UNREACHABLE,
      subject: server.id,
      payload: { serverId: server.id },
      traceId: "t2",
    });
    h.fake.script.length = 0;
    expect((await h.module.service.verify(ACTOR, server.id, "t3")).kind).toBe("ok");
    expect(h.events.at(-1)).toMatchObject({
      type: SERVER_REACHABLE,
      payload: { serverId: server.id },
      traceId: "t3",
    });
  });

  it("平台用不了连服务器的工具（unavailable）：这个用例不吞，往上抛；这台的状态不变", async () => {
    const unavailable: Executor = {
      configured: true,
      run: (_target, command) =>
        Promise.reject(
          new ExecutorError({
            kind: "unavailable",
            exitCode: null,
            stderr: "spawn ssh ENOENT",
            command,
          }),
        ),
      upload: () => Promise.reject(new Error("验活和验证连接不传文件")),
      download: () => Promise.reject(new Error("验活和验证连接不取文件")),
    };
    const h = createHarness({ executor: () => unavailable });
    const server = await withProfile(h, OK);
    await expect(h.module.service.verify(ACTOR, server.id)).rejects.toMatchObject({
      kind: "unavailable",
    });
    expect(h.repo.rows[0]?.reachability).toBe("unknown");
  });

  it("执行器抛了别的错：不是「不通」，原样往上抛", async () => {
    const h = createHarness({
      executor: () => ({
        configured: true,
        run: () => Promise.reject(new Error("接线错了")),
        upload: () => Promise.reject(new Error("验活和验证连接不传文件")),
        download: () => Promise.reject(new Error("验活和验证连接不取文件")),
      }),
    });
    const server = await withProfile(h, OK);
    await expect(h.module.service.verify(ACTOR, server.id)).rejects.toThrow("接线错了");
  });
});

describe("记一次探测结果（规格 RL-21、RL-60）", () => {
  it("没翻转不写状态、只挪「最近一次验活的时刻」；这台现在没有档案的那一次不记", async () => {
    const h = createHarness();
    const server = await withProfile(h, OK);
    expect(await h.module.service.recordReachability(server.id, OK, "ok")).toBe("flipped");
    expect(h.repo.writes.flipReachability).toBe(1);
    // 只拨 1 秒：拨满 180 秒会把验活定时器一并触发，那一轮也来记这一台，数就不干净了。
    h.clock.tick(1_000);
    expect(await h.module.service.recordReachability(server.id, OK, "ok")).toBe("unchanged");
    expect(h.repo.writes.flipReachability).toBe(1);
    expect(h.repo.writes.touchReachability).toBe(1);
    expect(h.repo.rows[0]?.reachabilityCheckedAt).toEqual(h.clock.now());
    expect(h.events.filter((event) => event.type === SERVER_REACHABLE)).toEqual([]);
    // 轮到它时档案刚被清掉
    await h.module.service.setSettings(ACTOR, server.id, { connection: null, appRoot: "" });
    const afterClear = h.repo.rows[0]?.updatedAt;
    h.clock.tick(1_000);
    expect(await h.module.service.recordReachability(server.id, OK, "unreachable")).toBe(
      "profile_changed",
    );
    expect(h.repo.rows[0]).toMatchObject({ reachability: "unknown", reachabilityCheckedAt: null });
    // 什么都不写：更新时间还停在清档案那一刻。
    expect(h.repo.rows[0]?.updatedAt).toEqual(afterClear);
  });

  it("探在途时档案整体换成了另一台（审查 D-01）：按旧档案记的那一次不记，回 profile_changed；按新档案记的照记", async () => {
    const h = createHarness();
    const server = await withProfile(h, OK);
    await h.module.service.setSettings(ACTOR, server.id, { connection: OTHER, appRoot: "" });
    const swappedAt = h.repo.rows[0]?.updatedAt;
    h.clock.tick(1_000);
    // 新档案那一台还没探过：旧档案那一台的「通」不许记成它的。
    expect(await h.module.service.recordReachability(server.id, OK, "ok")).toBe("profile_changed");
    expect(h.repo.rows[0]).toMatchObject({
      reachability: "unknown",
      reachabilityCheckedAt: null,
      lastReachableAt: null,
    });
    // 什么都不写：更新时间还停在换档案那一刻。
    expect(h.repo.rows[0]?.updatedAt).toEqual(swappedAt);
    // 「这台现在有档案」照样成立（档案在，只是换了一份）：光靠它拦不住。
    expect(await h.module.service.connectionOf(server.id)).toEqual(OTHER);
    expect(await h.module.service.recordReachability(server.id, OTHER, "ok")).toBe("flipped");
    expect(h.repo.rows[0]?.reachability).toBe("ok");
    // 服务器已经不在：gone。
    expect(await h.module.service.recordReachability(U(99), OK, "ok")).toBe("gone");
  });
});

describe("验活一轮（规格 RL-21）", () => {
  it("逐台探：通的和连不上的各记各的；unknown 变成有值不发事件", async () => {
    const h = createHarness();
    const up = await withProfile(h, OK, "up");
    const down = await withProfile(h, UNREACHABLE, "down");
    await h.module.keepalive.runRound();
    expect(h.fake.calls.map((call) => call.host).sort()).toEqual(
      [OK.host, UNREACHABLE.host].sort(),
    );
    expect(h.repo.rows.find((row) => row.id === up.id)).toMatchObject({ reachability: "ok" });
    expect(h.repo.rows.find((row) => row.id === down.id)).toMatchObject({
      reachability: "unreachable",
    });
    const flips = h.events.filter((event) => event.type === SERVER_UNREACHABLE);
    expect(flips).toEqual([]);
    expect(h.log.filter((line) => line.level === "warn")).toHaveLength(1);
  });

  it("两台里一台抛错：只影响这一台——记一条带 serverId 和 roundId 的错误，另一台照常更新", async () => {
    const h = createHarness({
      executor: (inner) => ({
        configured: true,
        run: (target, command, options) =>
          target.host === "boom.example"
            ? Promise.reject(new Error("桩：这一台炸了"))
            : inner.executor.run(target, command, options),
        upload: () => Promise.reject(new Error("验活和验证连接不传文件")),
        download: () => Promise.reject(new Error("验活和验证连接不取文件")),
      }),
    });
    const bad = await withProfile(h, { user: "deploy", host: "boom.example", port: 22 }, "bad");
    const good = await withProfile(h, OK, "good");
    await h.module.keepalive.runRound();
    expect(h.repo.rows.find((row) => row.id === good.id)?.reachability).toBe("ok");
    expect(h.repo.rows.find((row) => row.id === bad.id)?.reachability).toBe("unknown");
    const error = h.log.find((line) => line.level === "error");
    expect(error?.info).toMatchObject({ serverId: bad.id });
    expect(error?.info?.roundId).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.log.filter((line) => line.level === "error")).toHaveLength(1);
  });

  it("读路由只读库：清单、按编号读、读设置都不碰执行器", async () => {
    const h = createHarness();
    const server = await withProfile(h, OK);
    const before = h.fake.calls.length;
    const admin = { id: U(2), isAdmin: true, groupIds: [] as string[] };
    await h.module.service.list(admin);
    await h.module.service.get(admin, server.id);
    await h.module.service.getSettings(server.id);
    await h.module.service.canSee(admin, server.id);
    await h.module.service.connectionOf(server.id);
    expect(h.fake.calls).toHaveLength(before);
  });

  it("一轮在跑时关停：中止它，剩下的不再探，谁的状态都不改", async () => {
    const h = createHarness();
    // 两台都挂起：先探到的那一台卡住，被中止后剩下的那一台不再探（哪一台先探到看编号，不影响断言）。
    await withProfile(h, HANG, "one");
    await withProfile(h, HANG, "two");
    const round = h.module.keepalive.runRound();
    await settle();
    expect(h.module.keepalive.state().running).toBe(true);
    expect(h.fake.calls).toHaveLength(1);
    await h.module.service.shutdown();
    await round;
    await h.module.keepalive.whenIdle();
    expect(h.fake.calls).toHaveLength(1);
    expect(h.repo.writes.flipReachability).toBe(0);
    expect(h.repo.rows.map((row) => row.reachability)).toEqual(["unknown", "unknown"]);
    expect(h.timers.pendingCount()).toBe(0);
  });

  it("平台用不了连服务器的工具（unavailable）：只记日志，不改这台的状态", async () => {
    const h = createHarness({
      executor: () => ({
        configured: true,
        run: (_target, command) =>
          Promise.reject(
            new ExecutorError({
              kind: "unavailable",
              exitCode: null,
              stderr: "spawn ssh ENOENT",
              command,
            }),
          ),
        upload: () => Promise.reject(new Error("验活和验证连接不传文件")),
        download: () => Promise.reject(new Error("验活和验证连接不取文件")),
      }),
    });
    await withProfile(h, OK);
    await h.module.keepalive.runRound();
    expect(h.repo.rows[0]?.reachability).toBe("unknown");
    expect(h.repo.writes.flipReachability).toBe(0);
    expect(h.log.map((line) => line.level)).toContain("warn");
  });
});
