import { eventName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  AUTO_BLOCKED,
  BINDING_CREATED,
  BINDING_DELETED,
  BINDING_DOWN,
  BINDING_UPDATED,
  BINDING_UP,
  RELEASE_FAILED,
  RELEASE_INTERRUPTED,
  RELEASE_STARTED,
  RELEASE_SUCCEEDED,
  STEP_STATUSES,
  releaseInterruptedPayload,
  STEPS,
  payloadSchemas,
} from "./events.ts";
import { DEFAULT_TUNING, resolveDeployDeps } from "./shared.ts";
import {
  LIMITS,
  bindingSchema,
  preflightSchema,
  releaseDetailSchema,
  releaseSchema,
} from "./schemas.ts";

/**
 * 十个事件的名字与 payload 形状（规格 RL-60、RL-61 的形状半边；设计 06b「事件」），步骤表、常量的缺省值。
 * 不碰数据库：严格对象多一个键、少一个键都当场拦。
 */

const ID = "0123abcd-1111-4222-8333-444444444444";
const OTHER = "87654321-8888-7777-9999-555555555555";
const COMMIT = "a".repeat(40);

describe("十个事件", () => {
  it("名字都过 eventName，都登记了 payload 形状，恰好十个", () => {
    const names = [
      BINDING_CREATED,
      BINDING_UPDATED,
      BINDING_DELETED,
      BINDING_DOWN,
      BINDING_UP,
      RELEASE_STARTED,
      RELEASE_SUCCEEDED,
      RELEASE_FAILED,
      RELEASE_INTERRUPTED,
      AUTO_BLOCKED,
    ];
    for (const name of names) {
      expect(eventName.safeParse(name).success, name).toBe(true);
      expect(payloadSchemas[name], name).toBeDefined();
    }
    expect(Object.keys(payloadSchemas).sort()).toEqual([...names].sort());
  });

  it("绑定事件：主体是绑定编号的四个，payload 恰好是三个编号；建成、移除多一个 actorId", () => {
    const ids = { bindingId: ID, projectId: ID, serverId: OTHER };
    for (const type of [BINDING_DOWN, BINDING_UP]) {
      expect(payloadSchemas[type]?.safeParse(ids).success, type).toBe(true);
      expect(
        payloadSchemas[type]?.safeParse({ ...ids, actorId: ID }).success,
        `${type} 不带 actorId`,
      ).toBe(false);
      expect(payloadSchemas[type]?.safeParse({ bindingId: ID }).success).toBe(false);
    }
    for (const type of [BINDING_CREATED, BINDING_DELETED]) {
      expect(payloadSchemas[type]?.safeParse({ ...ids, actorId: ID }).success, type).toBe(true);
      expect(payloadSchemas[type]?.safeParse(ids).success, `${type} 要 actorId`).toBe(false);
    }
  });

  it("绑定改了：changes 只列真变了的键、至少一处；cause 是 admin 或 rollback；actorId 必给（回退时是点回退的人）", () => {
    const check = (payload: unknown): boolean =>
      payloadSchemas[BINDING_UPDATED]?.safeParse(payload).success ?? false;
    const base = { bindingId: ID, projectId: ID, serverId: OTHER, actorId: ID };
    expect(
      check({ ...base, changes: { enabled: { from: true, to: false } }, cause: "admin" }),
    ).toBe(true);
    expect(
      check({ ...base, changes: { autoRelease: { from: true, to: false } }, cause: "rollback" }),
    ).toBe(true);
    expect(check({ ...base, changes: {}, cause: "admin" })).toBe(false);
    expect(
      check({ ...base, changes: { enabled: { from: "true", to: "false" } }, cause: "admin" }),
    ).toBe(false);
    expect(
      check({ ...base, changes: { enabled: { from: true, to: false } }, cause: "deploy" }),
    ).toBe(false);
    expect(check({ ...base, changes: { appRoot: { changed: true } }, cause: "admin" })).toBe(false);
    const { actorId: _dropped, ...withoutActor } = base;
    expect(
      check({ ...withoutActor, changes: { enabled: { from: true, to: false } }, cause: "admin" }),
    ).toBe(false);
  });

  it("发布的四个：started 多 bindingId；succeeded 多 durationMs；failed 多 step、switchedBack；actorId 可省", () => {
    const common = {
      releaseId: ID,
      projectId: ID,
      serverId: OTHER,
      commit: COMMIT,
      trigger: "auto",
    };
    expect(payloadSchemas[RELEASE_STARTED]?.safeParse({ ...common, bindingId: ID }).success).toBe(
      true,
    );
    expect(
      payloadSchemas[RELEASE_STARTED]?.safeParse({ ...common, bindingId: ID, actorId: OTHER })
        .success,
    ).toBe(true);
    expect(payloadSchemas[RELEASE_STARTED]?.safeParse(common).success).toBe(false);
    expect(payloadSchemas[RELEASE_SUCCEEDED]?.safeParse({ ...common, durationMs: 0 }).success).toBe(
      true,
    );
    expect(
      payloadSchemas[RELEASE_SUCCEEDED]?.safeParse({ ...common, durationMs: -1 }).success,
    ).toBe(false);
    expect(
      payloadSchemas[RELEASE_SUCCEEDED]?.safeParse({ ...common, durationMs: 1.5 }).success,
    ).toBe(false);
    expect(
      payloadSchemas[RELEASE_FAILED]?.safeParse({ ...common, step: "health", switchedBack: true })
        .success,
    ).toBe(true);
    expect(
      payloadSchemas[RELEASE_FAILED]?.safeParse({ ...common, step: "deploy", switchedBack: true })
        .success,
    ).toBe(false);
    expect(
      payloadSchemas[RELEASE_FAILED]?.safeParse({ ...common, step: "health", switchedBack: "true" })
        .success,
    ).toBe(false);
    for (const type of [RELEASE_STARTED, RELEASE_SUCCEEDED, RELEASE_FAILED]) {
      expect(
        payloadSchemas[type]?.safeParse({
          ...common,
          bindingId: ID,
          durationMs: 1,
          step: "build",
          switchedBack: false,
          stdout: "x",
        }).success,
        `${type} 多一个键`,
      ).toBe(false);
      expect(
        payloadSchemas[type]?.safeParse({
          ...common,
          bindingId: ID,
          durationMs: 1,
          step: "build",
          switchedBack: false,
          commit: "abc",
        }).success,
      ).toBe(false);
    }
  });

  it("被打断：outcome 是五个值之一（第五个 rollback_failed 是勘误补的）；恰好五个键——不带 trigger、不带 actorId、不带 step", () => {
    const base = {
      releaseId: ID,
      projectId: ID,
      serverId: OTHER,
      commit: COMMIT,
    };
    for (const outcome of [
      "not_switched",
      "recovered",
      "rolled_back",
      "rollback_failed",
      "unreachable",
    ]) {
      expect(
        payloadSchemas[RELEASE_INTERRUPTED]?.safeParse({ ...base, outcome }).success,
        outcome,
      ).toBe(true);
    }
    expect(
      payloadSchemas[RELEASE_INTERRUPTED]?.safeParse({ ...base, outcome: "failed" }).success,
    ).toBe(false);
    expect(
      payloadSchemas[RELEASE_INTERRUPTED]?.safeParse({ ...base, outcome: "recovered", actorId: ID })
        .success,
    ).toBe(false);
    // 规格的事件表里它没有 trigger：多带一个键就不合形状（2026-11-30 实弹：式子里曾多要一个 trigger）。
    expect(
      payloadSchemas[RELEASE_INTERRUPTED]?.safeParse({
        ...base,
        outcome: "recovered",
        trigger: "person",
      }).success,
    ).toBe(false);
    expect(Object.keys(releaseInterruptedPayload.shape).sort()).toEqual([
      "commit",
      "outcome",
      "projectId",
      "releaseId",
      "serverId",
    ]);
  });

  it("自动发布被拦：reasons 至少一个、只含两个声明方面的码", () => {
    const base = { bindingId: ID, projectId: ID, serverId: OTHER, commit: COMMIT };
    expect(
      payloadSchemas[AUTO_BLOCKED]?.safeParse({ ...base, reasons: ["declaration_missing"] })
        .success,
    ).toBe(true);
    expect(
      payloadSchemas[AUTO_BLOCKED]?.safeParse({
        ...base,
        reasons: ["declaration_missing", "declaration_invalid"],
      }).success,
    ).toBe(true);
    expect(payloadSchemas[AUTO_BLOCKED]?.safeParse({ ...base, reasons: [] }).success).toBe(false);
    expect(
      payloadSchemas[AUTO_BLOCKED]?.safeParse({ ...base, reasons: ["server_unreachable"] }).success,
    ).toBe(false);
  });
});

describe("步骤表（规格 RL-39、RL-50）", () => {
  it("七步的次序是常量；一步五种结局", () => {
    expect(STEPS).toEqual(["fetch", "build", "migrate", "switch", "restart", "health", "cleanup"]);
    expect(STEP_STATUSES).toEqual(["pending", "running", "passed", "failed", "skipped"]);
  });
});

describe("常量的缺省值（规格「未确定」的初值）", () => {
  it("上限", () => {
    expect(LIMITS).toEqual({
      logPage: 200,
      logKeep: 500,
      listPage: 50,
      rawKeep: 10,
      migrationPreviewMax: 500,
      migrationListMax: 500,
      migrationNameMax: 200,
    });
  });

  it("时长：探测 60 秒、连通 10 秒、七步各自的时限、迁移的 list 60 秒、总时限 20 分钟、关停 2 秒", () => {
    expect(DEFAULT_TUNING.probeMs).toBe(60_000);
    expect(DEFAULT_TUNING.connectTimeoutMs).toBe(10_000);
    expect(DEFAULT_TUNING.stepTimeoutMs).toEqual({
      fetch: 120_000,
      build: 600_000,
      migrate: 600_000,
      switch: 30_000,
      restart: 120_000,
      health: 60_000,
      cleanup: 60_000,
    });
    expect(DEFAULT_TUNING.migrateListMs).toBe(60_000);
    expect(DEFAULT_TUNING.totalMs).toBe(20 * 60_000);
    expect(DEFAULT_TUNING.shutdownWaitMs).toBe(2_000);
  });

  it("时长都能从构造参数替换：只换一步的时限，别的六步和其余时长照旧", () => {
    const noop = (): Promise<never> => Promise.reject(new Error("不用"));
    const resolved = resolveDeployDeps({
      db: {} as never,
      eventLog: { emit: noop },
      canSeeProject: () => Promise.resolve(true),
      servers: {
        canSee: () => Promise.resolve(true),
        connectionOf: noop,
        factsOf: noop,
        recordReachability: noop,
      },
      executor: { configured: true, run: noop, upload: noop, download: noop },
      git: { run: noop },
      repoPathOf: (id) => id,
      dataDir: "/data",
      tuning: { stepTimeoutMs: { build: 1_000 }, probeMs: 5_000 },
    });
    expect(resolved.tuning.stepTimeoutMs.build).toBe(1_000);
    expect(resolved.tuning.stepTimeoutMs.fetch).toBe(120_000);
    expect(resolved.tuning.probeMs).toBe(5_000);
    expect(resolved.tuning.totalMs).toBe(20 * 60_000);
  });
});

describe("接口的形状（规格「几样形状」）", () => {
  it("Binding 十六键、Release 十四键、ReleaseDetail 多 steps、Preflight 七键", () => {
    // deployedVersion 是 2026-11-30 真机实弹后加的第十六个键（规格 RL-31 勘误）。
    expect(Object.keys(bindingSchema.shape).sort()).toEqual(
      [
        "id",
        "projectId",
        "serverId",
        "enabled",
        "autoRelease",
        "deployedCommit",
        "deployedVersion",
        "deployedAt",
        "ahead",
        "health",
        "healthCheckedAt",
        "lastHealthyAt",
        "runningVersion",
        "lastReleaseId",
        "createdAt",
        "updatedAt",
      ].sort(),
    );
    // Release 十五个键（2026-12-01 加 failureKind，规格 RL-45 勘误）；ReleaseDetail 多一个 steps。
    expect(Object.keys(releaseSchema.shape)).toHaveLength(15);
    expect(Object.keys(releaseDetailSchema.shape)).toHaveLength(16);
    expect(Object.keys(preflightSchema.shape).sort()).toEqual(
      [
        "deployable",
        "reasons",
        "commit",
        "subject",
        "committedAt",
        "fromCommit",
        "pendingMigrations",
      ].sort(),
    );
  });

  it("没有的值是空串或 null；多一个键不收；提交号是四十位十六进制", () => {
    const binding = {
      id: ID,
      projectId: ID,
      serverId: OTHER,
      enabled: true,
      autoRelease: false,
      deployedCommit: "",
      deployedVersion: "",
      deployedAt: "",
      ahead: false,
      health: "not_deployed",
      healthCheckedAt: "",
      lastHealthyAt: "",
      runningVersion: "",
      lastReleaseId: "",
      createdAt: "2026-11-30T00:00:00.000Z",
      updatedAt: "2026-11-30T00:00:00.000Z",
    };
    expect(bindingSchema.safeParse(binding).success).toBe(true);
    expect(bindingSchema.safeParse({ ...binding, appRoot: "/srv" }).success).toBe(false);
    expect(bindingSchema.safeParse({ ...binding, health: "green" }).success).toBe(false);
    expect(bindingSchema.safeParse({ ...binding, deployedCommit: "abc" }).success).toBe(false);
    const release = {
      id: ID,
      projectId: ID,
      serverId: OTHER,
      serverName: "prod-a",
      bindingId: "",
      commit: COMMIT,
      trigger: "auto",
      status: "running",
      step: "fetch",
      reason: "",
      switchedBack: false,
      failureKind: "",
      createdById: null,
      startedAt: "2026-11-30T00:00:00.000Z",
      finishedAt: "",
    };
    expect(releaseSchema.safeParse(release).success).toBe(true);
    expect(releaseSchema.safeParse({ ...release, createdById: "" }).success).toBe(false);
    expect(releaseSchema.safeParse({ ...release, status: "done" }).success).toBe(false);
    expect(releaseSchema.safeParse({ ...release, steps: [] }).success).toBe(false);
    // 失败收场的四种加上空串都收（不是失败的、老记录是空串）；表外的值不收。
    for (const failureKind of ["untouched", "switched_back", "not_switched_back", "unconfirmed"]) {
      expect(releaseSchema.safeParse({ ...release, failureKind }).success, failureKind).toBe(true);
    }
    expect(releaseSchema.safeParse({ ...release, failureKind: "rolled_back" }).success).toBe(false);
  });

  it("预检：pendingMigrations 是数组或 null，不是空串", () => {
    const preflight = {
      deployable: true,
      reasons: [],
      commit: COMMIT,
      subject: "x",
      committedAt: "2026-11-30T00:00:00.000Z",
      fromCommit: "",
      pendingMigrations: null,
    };
    expect(preflightSchema.safeParse(preflight).success).toBe(true);
    expect(preflightSchema.safeParse({ ...preflight, pendingMigrations: ["a.sql"] }).success).toBe(
      true,
    );
    expect(preflightSchema.safeParse({ ...preflight, pendingMigrations: "" }).success).toBe(false);
    expect(
      preflightSchema.safeParse({ ...preflight, deployable: true, reasons: ["server_unreachable"] })
        .success,
    ).toBe(true);
  });
});
