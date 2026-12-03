import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type CallOptions, type Reply } from "./testing/kit.ts";
import { seedGroup } from "./testing/people.ts";
import { leaksPath } from "./testing/projects.ts";
import {
  eventCount,
  HOST,
  registeredId,
  SERVERS,
  serverCount,
  serverRow,
  stageServers,
  type ServersStage,
} from "./testing/servers-stage.ts";

/**
 * 形状不合、旧路径、看不见回 404、不出路径不出秘密不出原文、没有免鉴权的机器入口（规格 RL-02、RL-03、RL-05、RL-06、RL-07）。
 */

/** 只在钥匙文件里出现的记号：任何响应、事件、日志里一个都不许有。 */
const KEY_MARK = "zq-key-7f3a-known-string";
/** 只在假执行器编排的标准错误里出现的记号（带一个像路径的尾巴）。 */
const STDERR_MARK = "zq-stderr-9c1d: /srv/secret/path: Permission denied";
/** 只在连接档案里出现的记号。 */
const PROFILE = { user: "zquser", host: "guarded.example", port: 24681 };
const APP_ROOT = "/srv/zq-app";

const SERVER_KEYS = [
  "avatar",
  "baseUrl",
  "createdAt",
  "id",
  "lastReachableAt",
  "name",
  "note",
  "reachability",
  "reachabilityCheckedAt",
  "updatedAt",
];

let database: DatabaseHandle;
let dir: string;
let dataDir: string;
let keyFile: string;
let stage: ServersStage;

const db = () => database.db;
/** 响应体去掉 requestId 之后的样子（看不见和不存在的回应要逐字相等，规格 RL-05）。 */
const withoutRequestId = (reply: Reply): unknown => {
  const { requestId: _requestId, ...rest } = reply.error ?? {};
  return rest;
};

beforeAll(async () => {
  database = await createTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "nexus-servers-guards-"));
  dataDir = join(dir, "data");
  await mkdir(dataDir);
  keyFile = join(dir, "deploy-key");
  // 一行记号，不是真钥匙：平台从头到尾不读它（规格 RL-14）。
  await writeFile(keyFile, `${KEY_MARK}\n`, "utf8");
  stage = await stageServers(database.db, { deployKeyFile: keyFile, dataDir });
  stage.fake.script.push({ host: PROFILE.host, outcome: { kind: "fail", stderr: STDERR_MARK } });
}, 60_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
  await rm(dir, { recursive: true, force: true });
});

describe("形状不合回 400，什么都不做（规格 RL-02）", () => {
  it("缺 name、port 不对、connection 带 password/key/keyFile、PATCH 空体、多带键、入口地址不合法、名字超长、编号不是 UUID：各 400；只多出那一次合法的登记，假执行器调用数不变", async () => {
    const { chief } = stage;
    const serversBefore = await serverCount(db());
    const eventsBefore = await eventCount(db());
    const callsBefore = stage.fake.calls.length;
    const post = (body: unknown): Promise<Reply> => chief.register(body);
    const expectInvalid = async (reply: Reply, label: string): Promise<void> => {
      expect(reply.status, label).toBe(400);
      expect(reply.error?.code, label).toBe("invalid_request");
    };

    const badBodies: unknown[] = [
      {},
      { name: "" },
      { name: "a".repeat(65) },
      { name: "a\nb" },
      { name: "x", baseUrl: "ftp://a.example.com" },
      { name: "x", baseUrl: "https://u:p@a.example.com" },
      { name: "x", avatar: "ABC" },
      { name: "x", note: "a\u0000b" },
      { name: "x", role: "prod" },
    ];
    for (const body of badBodies) await expectInvalid(await post(body), JSON.stringify(body));

    const id = registeredId(await post({ name: "shape" }));
    const connection = { user: "deploy", host: "h.example", port: 22 };
    const badSettings: unknown[] = [
      { connection: { ...connection, port: 0 }, appRoot: "" },
      { connection: { ...connection, port: 70000 }, appRoot: "" },
      { connection: { ...connection, port: "22" }, appRoot: "" },
      { connection: { ...connection, port: 22.5 }, appRoot: "" },
      { connection: { ...connection, password: "x" }, appRoot: "" },
      { connection: { ...connection, key: "x" }, appRoot: "" },
      { connection: { ...connection, keyFile: "/k" }, appRoot: "" },
      { connection: { ...connection, token: "x" }, appRoot: "" },
      { connection, appRoot: "relative/path" },
      { connection: { ...connection, user: "-deploy" }, appRoot: "" },
      { connection: { ...connection, host: "host/name" }, appRoot: "" },
      { connection, appRoot: undefined },
      { appRoot: "" },
    ];
    for (const body of badSettings) {
      await expectInvalid(await chief.setSettings(id, body), JSON.stringify(body));
    }

    await expectInvalid(await chief.patch(id, {}), "PATCH 空体");
    await expectInvalid(await chief.patch(id, { slug: "x" }), "PATCH 多带键");
    // serverId、groupId 不是 UUID：路径参数形状不合回 400（RL-02 的验收点名了这一条）。
    await expectInvalid(await chief.request("/api/v1/servers/not-a-uuid"), "serverId 不是 UUID");
    await expectInvalid(
      await chief.patch("not-a-uuid", { note: "x" }),
      "PATCH 的 serverId 不是 UUID",
    );
    await expectInvalid(
      await chief.request("/api/v1/groups/not-a-uuid/servers"),
      "groupId 不是 UUID",
    );
    // serverIds 里有重复：形状不合（同工程模块的 G-02）。
    await expectInvalid(await chief.claim(randomUUID(), [id, id]), "serverIds 有重复");

    expect(await serverCount(db())).toBe(serversBefore + 1);
    expect(await eventCount(db())).toBe(eventsBefore + 1);
    expect(stage.fake.calls.length).toBe(callsBefore);
  }, 30_000);
});

describe("旧路径一律 404（规格 RL-03）", () => {
  const OLD_PATHS = [
    "/api/platform/servers",
    "/api/platform/prod-ticket",
    "/api/platform/prod-apps",
    "/api/platform/app-deploy",
    "/api/platform/app-home",
    "/api/platform/servers/fetch-push-key",
    "/api/platform/deploy-log",
    "/api/projects/alpha/release",
    "/api/projects/alpha/release-auto",
    "/api/projects/alpha/migrations/pending",
  ];

  it("十个旧路径，读和写各回 404", async () => {
    expect(OLD_PATHS).toHaveLength(10);
    for (const path of OLD_PATHS) {
      for (const method of ["GET", "POST", "PUT", "DELETE"]) {
        const reply = await stage.chief.request(path, {
          method,
          ...(method === "GET" ? {} : { body: { name: "x", serverIds: [] } }),
        });
        expect(reply.status, `${method} ${path}`).toBe(404);
        expect(reply.error?.code, `${method} ${path}`).toBe("not_found");
      }
    }
  });
});

describe("访问级别与看不见回 404（规格 RL-01、RL-04、RL-05）", () => {
  it("八条管理路由：普通账号 403 auth_forbidden，什么都不动", async () => {
    const { alice } = stage;
    const serversBefore = await serverCount(db());
    const eventsBefore = await eventCount(db());
    const id = randomUUID();
    const groupId = randomUUID();
    const routes: Array<[string, CallOptions]> = [
      [SERVERS.list, { method: "POST", body: { name: "forbidden" } }],
      [SERVERS.member(id), { method: "PATCH", body: { note: "x" } }],
      [SERVERS.member(id), { method: "DELETE" }],
      [SERVERS.settings(id), { method: "GET" }],
      [SERVERS.settings(id), { method: "PUT", body: { connection: null, appRoot: "" } }],
      [SERVERS.verify(id), { method: "POST" }],
      [SERVERS.groupServers(groupId), { method: "GET" }],
      [SERVERS.groupServers(groupId), { method: "PUT", body: { serverIds: [] } }],
    ];
    for (const [path, init] of routes) {
      const reply = await alice.request(path, init);
      expect(reply.status, `${String(init.method)} ${path}`).toBe(403);
      expect(reply.error?.code, `${String(init.method)} ${path}`).toBe("auth_forbidden");
    }
    expect(await serverCount(db())).toBe(serversBefore);
    expect(await eventCount(db())).toBe(eventsBefore);
  });

  it("乙按编号读甲的组认领的服务器：404，响应体去掉 requestId 后与不存在的编号逐字相等；清单里不出现；管理员读得到", async () => {
    const { alice, bob, chief } = stage;
    const group = await seedGroup(db(), { name: "guards", memberIds: [alice.id] });
    const hidden = registeredId(await chief.register({ name: "hidden" }));
    const open = registeredId(await chief.register({ name: "open-for-all" }));
    const claimed = await chief.claim(group.id, [hidden]);
    expect(claimed.status).toBe(200);

    const denied = await bob.member(hidden);
    const missing = await bob.request(SERVERS.member(randomUUID()));
    expect(denied.status).toBe(404);
    expect(denied.error?.code).toBe("not_found");
    expect(missing.status).toBe(404);
    expect(withoutRequestId(denied)).toEqual(withoutRequestId(missing));

    const list = await bob.list();
    const ids = (list.body as { servers: Array<{ id: string }> }).servers.map(
      (server) => server.id,
    );
    expect(ids).not.toContain(hidden);
    expect(ids).toContain(open);
    expect((await chief.member(hidden)).status).toBe(200);
  });
});

describe("不出路径、不出秘密、不出原文（规格 RL-06）", () => {
  it("登记、读、改、设置、验证连接、删的全部响应正文：不含 DATA_DIR 的值、钥匙文件的位置、编排的标准错误原文、钥匙串", async () => {
    const { chief } = stage;
    const created = await chief.register({
      name: "leak-probe",
      baseUrl: "https://app.example.com",
    });
    const id = registeredId(created);
    const replies: Reply[] = [created];
    replies.push(await chief.setSettings(id, { connection: PROFILE, appRoot: APP_ROOT }));
    replies.push(await chief.verify(id, "req-verify-leak"));
    replies.push(await chief.settings(id));
    replies.push(await chief.patch(id, { note: "改一句" }));
    replies.push(await chief.member(id));
    replies.push(await chief.list());
    replies.push(await chief.remove(id));

    const failed = replies.find((reply) => reply.requestId === "req-verify-leak");
    expect(failed?.status, "验证连接走的是编排的失败").toBe(200);
    expect(failed?.body).toMatchObject({ ok: false });
    const text = JSON.stringify(replies.map((reply) => reply.body));
    // 对照组：这几样的值都是非空的串，查的不是空串。
    expect(dataDir.length).toBeGreaterThan(5);
    expect(leaksPath(text, dataDir), "DATA_DIR").toBe(false);
    expect(leaksPath(text, keyFile), "钥匙文件的位置").toBe(false);
    expect(text).not.toContain(KEY_MARK);
    expect(text).not.toContain(STDERR_MARK);
    expect(text).not.toContain("Permission denied");
  });

  it("非管理员的清单和详情：没有任何键的值是档案里的用户名或主机，也不含应用根目录；Server 恰好十个键", async () => {
    const { alice, bob, carol, chief } = stage;
    const id = registeredId(await chief.register({ name: "profile-probe" }));
    const set = await chief.setSettings(id, {
      connection: PROFILE,
      appRoot: APP_ROOT,
    });
    expect(JSON.stringify(set.body), "管理员的设置那条上看得到").toContain(PROFILE.user);
    for (const person of [alice, bob, carol, chief]) {
      const list = await person.list();
      const servers = (list.body as { servers: Array<Record<string, unknown>> }).servers;
      expect(
        servers.find((server) => server.id === id),
        "没被认领的服务器人人看得见",
      ).toBeDefined();
      const text = JSON.stringify(list.body);
      expect(text).not.toContain(PROFILE.user);
      expect(text).not.toContain(PROFILE.host);
      expect(text).not.toContain("zq-app");
      for (const server of servers) {
        for (const [key, value] of Object.entries(server)) {
          expect(value, key).not.toBe(PROFILE.user);
          expect(value, key).not.toBe(PROFILE.host);
        }
      }
      const detail = await person.member(id);
      expect(detail.status).toBe(200);
      expect(Object.keys((detail.body as { server: object }).server).sort()).toEqual(SERVER_KEYS);
      expect(JSON.stringify(detail.body)).not.toContain(PROFILE.host);
    }
  });

  it("失败场景的日志里有同一请求号的报错行：验证连接不通，标准错误原文带着请求号进了日志，没有回给调用方", async () => {
    const { app, chief } = stage;
    const id = registeredId(await chief.register({ name: "log-probe" }));
    await chief.setSettings(id, { connection: PROFILE, appRoot: "" });
    const reply = await chief.verify(id, "req-verify-log");
    expect(reply.status).toBe(200);
    const lines = app.log
      .entries()
      .filter(
        (entry) =>
          entry.requestId === "req-verify-log" && (entry.level === 40 || entry.level === 50),
      );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ serverId: id, stderr: STDERR_MARK, exitCode: 1 });
    expect(JSON.stringify(reply.body)).not.toContain(STDERR_MARK);
  });

  it("执行器抛了别的错：路由回 500 internal_error，日志里有同一请求号的报错行，这台的状态不变、原因没有外露", async () => {
    const broken = await stageServers(database.db, {
      deployKeyFile: keyFile,
      dataDir,
      executor: {
        configured: true,
        run: () => Promise.reject(new Error("接线错了")),
        upload: () => Promise.reject(new Error("验证连接不传文件")),
        download: () => Promise.reject(new Error("验证连接不取文件")),
      },
    });
    try {
      const id = registeredId(await broken.chief.register({ name: "broken-executor" }));
      await broken.chief.setSettings(id, {
        connection: PROFILE,
        appRoot: "",
      });
      const reply = await broken.chief.verify(id, "req-verify-500");
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect(JSON.stringify(reply.body)).not.toContain("接线错了");
      const lines = broken.app.log
        .entries()
        .filter((entry) => entry.requestId === "req-verify-500");
      expect(lines.some((entry) => entry.level === 50)).toBe(true);
      expect((await serverRow(database.db, id))?.reachability).toBe("unknown");
    } finally {
      await broken.stop();
    }
  });
});

describe("没有免鉴权的机器入口（规格 RL-07）", () => {
  it("未登录打十条路由一律 401：带 X-Forwarded-For: 127.0.0.1、旧的时间戳和签名两个请求头、旧的钩子令牌请求头也是 401；什么都没落，假执行器一次没调", async () => {
    const { app } = stage;
    const id = randomUUID();
    const groupId = randomUUID();
    const routes: Array<[string, RequestInit]> = [
      [SERVERS.list, { method: "GET" }],
      [SERVERS.list, { method: "POST", body: JSON.stringify({ name: "x" }) }],
      [SERVERS.member(id), { method: "GET" }],
      [SERVERS.member(id), { method: "PATCH", body: JSON.stringify({ note: "x" }) }],
      [SERVERS.member(id), { method: "DELETE" }],
      [SERVERS.settings(id), { method: "GET" }],
      [
        SERVERS.settings(id),
        { method: "PUT", body: JSON.stringify({ connection: null, appRoot: "" }) },
      ],
      [SERVERS.verify(id), { method: "POST" }],
      [SERVERS.groupServers(groupId), { method: "GET" }],
      [SERVERS.groupServers(groupId), { method: "PUT", body: JSON.stringify({ serverIds: [] }) }],
    ];
    // 旧系统那两个入口认的请求头，名字不进规格：这里要验的是「任何请求头都造不出无账号的调用」。
    const headers: Array<[string, Record<string, string>]> = [
      ["什么都不带", {}],
      ["回环地址", { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" }],
      [
        "旧的时间戳和签名",
        {
          "x-nexus-timestamp": String(Math.floor(Date.now() / 1000)),
          "x-nexus-signature": "deadbeef".repeat(4),
        },
      ],
      [
        "旧的钩子令牌",
        { "x-nexus-token": randomUUID() + randomUUID(), authorization: `Bearer ${randomUUID()}` },
      ],
    ];
    const serversBefore = await serverCount(db());
    const eventsBefore = await eventCount(db());
    const callsBefore = stage.fake.calls.length;
    for (const [label, extra] of headers) {
      for (const [path, init] of routes) {
        const res = await app.app.request(path, {
          ...init,
          headers: {
            ...HOST,
            ...(init.body === undefined ? {} : { "content-type": "application/json" }),
            ...extra,
          },
        });
        expect(res.status, `${label}：${String(init.method)} ${path}`).toBe(401);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code, `${label}：${path}`).toBe("auth_required");
      }
    }
    // 想在请求体里塞一个调用方：访问闸在读正文之前就拦了，连 400 都轮不到。
    const smuggled = await app.app.request(SERVERS.list, {
      method: "POST",
      headers: { ...HOST, "content-type": "application/json", "x-forwarded-for": "127.0.0.1" },
      body: JSON.stringify({ name: "x", platform: true, behalfOf: randomUUID() }),
    });
    expect(smuggled.status).toBe(401);
    expect(await serverCount(db())).toBe(serversBefore);
    expect(await eventCount(db())).toBe(eventsBefore);
    expect(stage.fake.calls.length).toBe(callsBefore);
  }, 30_000);
});
