import type { DatabaseHandle } from "@nexus/db";
import type { GitRunner } from "@nexus/projects";
import { createGitRunner } from "@nexus/projects";
import type { Connection } from "@nexus/servers";
import { createSshExecutor } from "@nexus/servers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { bindingIdOf, deployEvents, releaseCount, releaseIdOf } from "./testing/deploy-tables.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 预检（规格 RL-26、RL-35，并入 RL-36 的「七种原因各回对应的码、什么都不落」）：七种原因各造一个；
 * 迁移的预告是平台这边用 git 算的；远端只有一条什么都不改的命令。PROJECTS_ROOT 是临时目录，git 是真的。
 */

const PREFLIGHT_KEYS = [
  "commit",
  "committedAt",
  "deployable",
  "fromCommit",
  "pendingMigrations",
  "reasons",
  "subject",
];
const BUILD = "echo building";
const MIGRATING = declaration({
  migrations: {
    dir: "migrations",
    list: "node dist/migrate.js --pending",
    apply: "node dist/migrate.js up",
  },
});
type PreflightReply = Awaited<ReturnType<DeployStage["alice"]["preflight"]>>;

let database: DatabaseHandle;
let stage: DeployStage;
const db = () => database.db;
let serial = 0;
const fresh = (prefix: string): string => `${prefix}-${String((serial += 1))}`;
/** 一条用例独占的一台主机（假服务器的编排按主机名认，连不上那几条靠主机名约定）。 */
const ownHost = (prefix: string): Connection => ({
  user: "deploy",
  host: `${prefix}-${String(serial)}.example`,
  port: 22,
});

/** 甲建一个带声明的工程、管理员登记一台并绑上，回编号和此刻默认分支的提交。 */
async function ready(
  app: DeployStage,
  prefix: string,
  declarationText = declaration(),
  options: { connection?: Connection; appRoot?: string } = {},
): Promise<{ projectId: string; serverId: string; bindingId: string; head: string }> {
  const projectId = await app.alice.newProject(fresh(`${prefix}-proj`));
  const head = await app.pushFiles(projectId, { "nexus.deploy.json": declarationText });
  const serverId = await app.chief.server(fresh(`${prefix}-srv`), {
    ...(options.connection === undefined ? {} : { connection: options.connection }),
    ...(options.appRoot === undefined ? {} : { appRoot: options.appRoot }),
  });
  const bindingId = bindingIdOf(await app.chief.bind(projectId, serverId));
  return { projectId, serverId, bindingId, head };
}

/** 200 时的预检正文；不是 200 就把正文摊开。 */
function preflightOf(reply: PreflightReply): Record<string, unknown> {
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return (reply.body as { preflight: Record<string, unknown> }).preflight;
}

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("都正常（规格 RL-35）", () => {
  it("deployable 真、reasons 空，恰好七个键；commit 等于默认分支最新提交；声明没有迁移目录时 pendingMigrations 是 null；远端只收到一条 true；库不变、默认分支不变", async () => {
    const { alice } = stage;
    const { projectId, bindingId, head } = await ready(stage, "fine");
    const releasesBefore = await releaseCount(db());
    const eventsBefore = (await deployEvents(db())).length;
    const callsBefore = stage.base.calls.length;
    const preflight = preflightOf(await alice.preflight(bindingId, "release"));
    expect(Object.keys(preflight).sort()).toEqual(PREFLIGHT_KEYS);
    expect(preflight).toMatchObject({
      deployable: true,
      reasons: [],
      commit: head,
      subject: "测试推进默认分支",
      // 提交时间是 git 记的真时间（带时区），不是应用的时钟。
      committedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/),
      fromCommit: "",
      pendingMigrations: null,
    });
    // 远端只有那一条什么都不改的命令；假服务器一次没被叫到（没有写操作）。
    expect(stage.base.calls.slice(callsBefore).map((call) => call.command)).toEqual([["true"]]);
    expect(stage.fake.state.calls).toHaveLength(0);
    expect(await releaseCount(db())).toBe(releasesBefore);
    expect((await deployEvents(db())).length).toBe(eventsBefore);
    expect(await stage.headOf(projectId)).toBe(head);
    // 不带 mode 也是发布的预检。
    expect(preflightOf(await alice.preflight(bindingId))).toMatchObject({
      deployable: true,
      commit: head,
    });
  }, 30_000);
});

describe("七种原因各造一个，发起回对应的码、什么都不落（规格 RL-35、RL-36）", () => {
  it("binding_disabled：停用后 reasons 恰含它；发起 409 deploy_binding_disabled，记录不多", async () => {
    const { alice } = stage;
    const { bindingId } = await ready(stage, "r-disabled");
    expect((await stage.chief.disable(bindingId)).status).toBe(200);
    expect(preflightOf(await alice.preflight(bindingId)).reasons).toEqual(["binding_disabled"]);
    const before = await releaseCount(db());
    const reply = await alice.release(bindingId);
    expect(reply.status).toBe(409);
    expect(reply.error?.code).toBe("deploy_binding_disabled");
    expect(await releaseCount(db())).toBe(before);
  }, 30_000);

  it("release_in_flight：同工程另一台服务器上有在途的发布；发起 409 deploy_release_in_flight；收场后预检又通过", async () => {
    const { alice, chief } = stage;
    const { projectId, bindingId } = await ready(stage, "r-flight", declaration({ build: BUILD }));
    const otherServer = await chief.server(fresh("r-flight-srv-2"), {
      connection: ownHost("flight-2"),
    });
    const otherBinding = bindingIdOf(await chief.bind(projectId, otherServer));
    stage.fake.script.push({ step: "step", commandIncludes: BUILD, outcome: "timeout" });
    try {
      expect((await alice.release(otherBinding)).status).toBe(202);
      await waitFor("构建那一条命令", () =>
        stage.fake.state.calls.some((call) => call.args.includes(BUILD)),
      );
      expect(preflightOf(await alice.preflight(bindingId)).reasons).toEqual(["release_in_flight"]);
      const before = await releaseCount(db());
      const reply = await alice.release(bindingId);
      expect(reply.status).toBe(409);
      expect(reply.error?.code).toBe("deploy_release_in_flight");
      expect(await releaseCount(db())).toBe(before);
    } finally {
      stage.fake.script.pop();
    }
    await stage.advance(600_000);
    expect(preflightOf(await alice.preflight(bindingId)).deployable).toBe(true);
  }, 30_000);

  it("几个原因同时在时先说停用（审查 D-10 的 B03）：停用、同工程又有在途——reasons 的第一个是 binding_disabled，发起回的也是 deploy_binding_disabled", async () => {
    const { alice, chief } = stage;
    const { projectId, bindingId } = await ready(stage, "r-order", declaration({ build: BUILD }));
    const otherServer = await chief.server(fresh("r-order-srv-2"), {
      connection: ownHost("order-2"),
    });
    const otherBinding = bindingIdOf(await chief.bind(projectId, otherServer));
    expect((await chief.disable(otherBinding)).status).toBe(200);
    stage.fake.script.push({ step: "step", commandIncludes: BUILD, outcome: "timeout" });
    try {
      expect((await alice.release(bindingId)).status).toBe(202);
      await waitFor("构建那一条命令", () =>
        stage.fake.state.calls.some((call) => call.args.includes(BUILD)),
      );
      // 两个都成立：停用排在在途之前（拒绝的码取第一个）。
      const view = preflightOf(await alice.preflight(otherBinding));
      expect(view.reasons).toEqual(["binding_disabled", "release_in_flight"]);
      const before = await releaseCount(db());
      const reply = await alice.release(otherBinding);
      expect(reply.status).toBe(409);
      expect(reply.error?.code).toBe("deploy_binding_disabled");
      expect(await releaseCount(db())).toBe(before);
    } finally {
      stage.fake.script.pop();
    }
    await stage.advance(600_000);
  }, 30_000);

  it("unconfigured：应用根目录没配、连接档案没配、平台没配部署钥匙（真执行器）——发起都是 409 deploy_server_unreachable，话里说清是哪一样", async () => {
    const { alice } = stage;
    const bare = await ready(stage, "r-bare", declaration(), { appRoot: "" });
    expect(preflightOf(await alice.preflight(bare.bindingId)).reasons).toEqual(["unconfigured"]);
    const refused = await alice.release(bare.bindingId);
    expect(refused.status).toBe(409);
    expect(refused.error?.code).toBe("deploy_server_unreachable");
    expect(refused.error?.message).toContain("应用根目录");

    // 没配连接档案：登记时就不给设置。
    const projectId = await stage.alice.newProject(fresh("r-noprofile-proj"));
    await stage.pushFiles(projectId, { "nexus.deploy.json": declaration() });
    const noProfile = await stage.chief.registerServer(fresh("r-noprofile-srv"));
    const noProfileBinding = bindingIdOf(await stage.chief.bind(projectId, noProfile));
    expect(preflightOf(await alice.preflight(noProfileBinding)).reasons).toEqual(["unconfigured"]);

    // 平台没配部署钥匙：给发布模块一个没配钥匙的真执行器（configured 是假）。
    const keyless = await stageDeploy(db(), {
      executor: createSshExecutor({ knownHostsFile: join(stage.dataDir, "known_hosts") }),
      dataDir: join(stage.dataDir, "keyless"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const local = await ready(keyless, "r-keyless", declaration(), {
        connection: ownHost("keyless"),
      });
      expect(preflightOf(await keyless.alice.preflight(local.bindingId)).reasons).toEqual([
        "unconfigured",
      ]);
      const reply = await keyless.alice.release(local.bindingId);
      expect(reply.status).toBe(409);
      expect(reply.error?.message).toContain("部署钥匙");
    } finally {
      await keyless.stop();
    }
  }, 30_000);

  it("declaration_missing：提交里没有声明；declaration_invalid：缺启动命令、迁移三样缺一、dir 以 / 开头——发起都是 422 deploy_declaration_invalid", async () => {
    const { alice } = stage;
    const missing = await ready(stage, "r-missing", "# 这不是一份 JSON 声明\n");
    // 文件在、内容不是合法的 JSON：算「不合形」；把文件拿掉才是「缺失」。
    expect(preflightOf(await alice.preflight(missing.bindingId)).reasons).toEqual([
      "declaration_invalid",
    ]);
    const projectId = await stage.alice.newProject(fresh("r-absent-proj"));
    await stage.pushFiles(projectId, { "README.md": "# 没有声明文件\n" });
    const absentServer = await stage.chief.server(fresh("r-absent-srv"), {
      connection: ownHost("absent"),
    });
    const absent = bindingIdOf(await stage.chief.bind(projectId, absentServer));
    expect(preflightOf(await alice.preflight(absent)).reasons).toEqual(["declaration_missing"]);
    const missingReply = await alice.release(absent);
    expect(missingReply.status).toBe(422);
    expect(missingReply.error?.code).toBe("deploy_declaration_invalid");

    const invalid: Array<[string, string]> = [
      ["缺启动命令", JSON.stringify({ port: 8080 })],
      [
        "迁移缺 apply",
        JSON.stringify({
          start: "node dist/main.js",
          port: 8080,
          migrations: { dir: "migrations", list: "ls" },
        }),
      ],
      [
        "dir 以 / 开头",
        JSON.stringify({
          start: "node dist/main.js",
          port: 8080,
          migrations: { dir: "/migrations", list: "ls", apply: "up" },
        }),
      ],
      ["多一个键", JSON.stringify({ start: "node dist/main.js", port: 8080, replicas: 2 })],
    ];
    for (const [index, [label, text]] of invalid.entries()) {
      const { bindingId } = await ready(stage, `r-invalid-${String(index + 1)}`, text);
      expect(preflightOf(await alice.preflight(bindingId)).reasons, label).toEqual([
        "declaration_invalid",
      ]);
      const reply = await alice.release(bindingId);
      expect(reply.status, label).toBe(422);
      expect(reply.error?.code, label).toBe("deploy_declaration_invalid");
    }
  }, 30_000);

  it("nothing_to_rollback：回退的预检 reasons 恰含它；回退 409 deploy_nothing_to_rollback", async () => {
    const { alice } = stage;
    const { bindingId } = await ready(stage, "r-nothing");
    expect(preflightOf(await alice.preflight(bindingId, "rollback")).reasons).toEqual([
      "nothing_to_rollback",
    ]);
    // 发布的预检不受影响。
    expect(preflightOf(await alice.preflight(bindingId)).deployable).toBe(true);
    const reply = await alice.rollback(bindingId);
    expect(reply.status).toBe(409);
    expect(reply.error?.code).toBe("deploy_nothing_to_rollback");
  }, 30_000);

  it("server_unreachable：主机连不上；发起 409；假执行器挂起时 10 秒内回；自始至终没有到远端去问写操作", async () => {
    const { alice } = stage;
    const fakeBefore = stage.fake.state.calls.length;
    const down = await ready(stage, "r-down", declaration(), {
      connection: { user: "deploy", host: "unreachable.example", port: 22 },
    });
    expect(preflightOf(await alice.preflight(down.bindingId)).reasons).toEqual([
      "server_unreachable",
    ]);
    const reply = await alice.release(down.bindingId);
    expect(reply.status).toBe(409);
    expect(reply.error?.code).toBe("deploy_server_unreachable");

    // 挂起（主机名约定 hang. 开头）：那一条 true 挂到 10 秒的超时，用注入的时钟拨过去。
    const slow = await ready(stage, "r-hang", declaration(), {
      connection: { user: "deploy", host: "hang.example", port: 22 },
    });
    const callsBefore = stage.base.calls.length;
    const startedAt = stage.clock.now();
    const pending = alice.preflight(slow.bindingId);
    await waitFor("那一条 true", () => stage.base.calls.length > callsBefore);
    await stage.advance(10_000);
    expect(preflightOf(await pending).reasons).toEqual(["server_unreachable"]);
    expect(stage.clock.now().getTime() - startedAt.getTime(), "10 秒内回").toBeLessThanOrEqual(
      10_000,
    );
    expect(stage.fake.state.calls.length).toBe(fakeBefore);
  }, 30_000);
});

describe("迁移的预告是平台这边用 git 算的（规格 RL-35，裁决第 4 题）", () => {
  it("第一次发布是目标提交里迁移目录下的全部；发成一次后是空；目录里多两个文件之后是那两个", async () => {
    const { alice } = stage;
    const projectId = await stage.alice.newProject(fresh("preview-proj"));
    const first = await stage.pushFiles(projectId, {
      "nexus.deploy.json": MIGRATING,
      "migrations/001_a.sql": "-- a\n",
    });
    const serverId = await stage.chief.server(fresh("preview-srv"), {
      connection: ownHost("preview"),
    });
    const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
    expect(preflightOf(await alice.preflight(bindingId)).pendingMigrations).toEqual([
      "migrations/001_a.sql",
    ]);

    releaseIdOf(await alice.release(bindingId));
    await stage.settled();
    expect(preflightOf(await alice.preflight(bindingId)).pendingMigrations).toEqual([]);

    await stage.pushFiles(projectId, {
      "migrations/002_b.sql": "-- b\n",
      "migrations/003_c.sql": "-- c\n",
    });
    const preview = preflightOf(await alice.preflight(bindingId));
    expect(preview.pendingMigrations).toEqual(["migrations/002_b.sql", "migrations/003_c.sql"]);
    expect(preview.fromCommit).toBe(first);
    expect(preview.deployable).toBe(true);
  }, 30_000);

  it("git 读不出是 null，预检照样通过", async () => {
    const real = createGitRunner();
    const failing: GitRunner = {
      async run(args, cwd) {
        if (args.includes("diff") || args.includes("ls-tree")) throw new Error("zq-git-down");
        return real.run(args, cwd);
      },
    };
    const local = await stageDeploy(db(), {
      git: failing,
      dataDir: join(stage.dataDir, "gitdown"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const projectId = await local.alice.newProject(fresh("gitdown-proj"));
      await stage.pushFiles(projectId, {
        "nexus.deploy.json": MIGRATING,
        "migrations/001.sql": "-- x\n",
      });
      const serverId = await local.chief.server(fresh("gitdown-srv"), {
        connection: ownHost("gitdown"),
      });
      const bindingId = bindingIdOf(await local.chief.bind(projectId, serverId));
      const preview = preflightOf(await local.alice.preflight(bindingId));
      expect(preview.deployable).toBe(true);
      expect(preview.pendingMigrations).toBeNull();
    } finally {
      await local.stop();
    }
  }, 30_000);
});

describe("回退的预检（规格 RL-26、RL-55）", () => {
  it("发过两个提交之后：要发的提交是上一次发成的那个；那台上的提交是当前这个", async () => {
    const { alice } = stage;
    const projectId = await stage.alice.newProject(fresh("rb-proj"));
    const a = await stage.pushFiles(projectId, {
      "nexus.deploy.json": declaration({ start: "node dist/old.js" }),
    });
    const serverId = await stage.chief.server(fresh("rb-srv"), { connection: ownHost("rb") });
    const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
    releaseIdOf(await alice.release(bindingId));
    await stage.settled();
    const b = await stage.pushFiles(projectId, {
      "nexus.deploy.json": declaration({ start: "node dist/new.js" }),
    });
    releaseIdOf(await alice.release(bindingId));
    await stage.settled();

    expect(preflightOf(await alice.preflight(bindingId, "rollback"))).toMatchObject({
      deployable: true,
      reasons: [],
      commit: a,
      fromCommit: b,
      pendingMigrations: null,
    });
    // 真按旧提交的声明跑是七步的事（deploy-rollback）。
  }, 30_000);
});
