import type { Db, Tx } from "@nexus/db";
import type { BindingShape, DeployedTarget } from "@nexus/deploy";
import type { EmitInput, EventRecord } from "@nexus/event-log";
import type { ServerFacts } from "@nexus/servers";
import { describe, expect, it } from "vitest";
import { PORTAL_ENTRY_UPDATED } from "./events.ts";
import type { NewPortalEntry, PortalEntryRow, PortalRepo } from "./repo.ts";
import type { AppEntryConfig } from "./schemas.ts";
import { createPortalService } from "./service.ts";
import {
  DEFAULT_ENTRY,
  createPortalContext,
  resolvePortalDeps,
  type Caller,
  type PortalProject,
} from "./shared.ts";

const T0 = new Date("2026-12-06T00:00:00.000Z");
const ADMIN: Caller = { id: "10000000-0000-4000-8000-000000000001", isAdmin: true, groupIds: [] };
const USER: Caller = {
  id: "10000000-0000-4000-8000-000000000002",
  isAdmin: false,
  groupIds: ["20000000-0000-4000-8000-000000000001"],
};
const PROJ_ADMIN: Caller = {
  id: "10000000-0000-4000-8000-000000000003",
  isAdmin: false,
  groupIds: [],
};
const PROJ_A = "30000000-0000-4000-8000-000000000001";
const PROJ_B = "30000000-0000-4000-8000-000000000002";
const PROJ_C = "30000000-0000-4000-8000-000000000003";
const SRV_1 = "40000000-0000-4000-8000-000000000001";
const BIND_A = "50000000-0000-4000-8000-000000000001";
const BIND_B = "50000000-0000-4000-8000-000000000002";
const COMMIT = "a".repeat(40);

function makeBinding(overrides: Partial<BindingShape>): BindingShape {
  return {
    id: BIND_A,
    projectId: PROJ_A,
    serverId: SRV_1,
    enabled: true,
    autoRelease: false,
    deployedCommit: COMMIT,
    deployedAt: T0.toISOString(),
    ahead: false,
    health: "healthy",
    healthCheckedAt: T0.toISOString(),
    lastHealthyAt: T0.toISOString(),
    runningVersion: "1.2.3",
    deployedVersion: "1.2.3",
    lastReleaseId: "",
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    ...overrides,
  };
}

interface HarnessState {
  rows: Map<string, PortalEntryRow>;
  projects: PortalProject[];
  visibleForUser: Set<string>;
  groups: Map<string, number>;
  viewers: Map<string, number>;
  projectAdmins: Map<string, Set<string>>;
  bindings: BindingShape[];
  targets: Map<string, DeployedTarget>;
  servers: Map<string, ServerFacts>;
  emitted: EmitInput[];
  upsertCalls: number;
  deleteCalls: number;
  failUpsert?: unknown;
}

function setup(initial: Partial<HarnessState> = {}) {
  const state: HarnessState = {
    rows: new Map(),
    projects: [
      { id: PROJ_A, slug: "alpha", displayName: "Alpha", avatar: "A" },
      { id: PROJ_B, slug: "beta", displayName: "Beta", avatar: "B" },
      { id: PROJ_C, slug: "gamma", displayName: "", avatar: "" },
    ],
    visibleForUser: new Set([PROJ_A, PROJ_C]),
    groups: new Map([[PROJ_A, 1]]),
    viewers: new Map(),
    projectAdmins: new Map([[PROJ_B, new Set([PROJ_ADMIN.id])]]),
    bindings: [
      makeBinding({ id: BIND_A, projectId: PROJ_A }),
      makeBinding({ id: BIND_B, projectId: PROJ_B, health: "unhealthy", runningVersion: "0.9.0" }),
    ],
    targets: new Map([
      [PROJ_A, { bindingId: BIND_A, serverId: SRV_1, port: 8000 }],
      [PROJ_B, { bindingId: BIND_B, serverId: SRV_1, port: 8001 }],
    ]),
    servers: new Map([[SRV_1, { name: "prod-box", appRoot: "/srv/apps" }]]),
    emitted: [],
    upsertCalls: 0,
    deleteCalls: 0,
    ...initial,
  };

  const repo: PortalRepo = {
    async findByProjectId(_ex, projectId) {
      return state.rows.get(projectId);
    },
    async findByEffectiveSubpath(_ex, effectiveSubpath) {
      for (const row of state.rows.values()) {
        if (row.effectiveSubpath === effectiveSubpath) return row;
      }
      return undefined;
    },
    async listByProjectIds(_ex, projectIds) {
      const want = new Set(projectIds);
      return [...state.rows.values()].filter((row) => want.has(row.projectId));
    },
    async listAll() {
      return [...state.rows.values()];
    },
    async upsert(_tx, row: NewPortalEntry) {
      state.upsertCalls += 1;
      if (state.failUpsert !== undefined) throw state.failUpsert;
      const saved: PortalEntryRow = {
        projectId: row.projectId,
        entryMode: row.entryMode ?? "subpath",
        subpath: row.subpath ?? "",
        effectiveSubpath: row.effectiveSubpath ?? null,
        externalUrl: row.externalUrl ?? "",
        icon: row.icon ?? "",
        description: row.description ?? "",
        category: row.category ?? "",
        published: row.published ?? true,
        sortOrder: row.sortOrder ?? 0,
        updatedById: row.updatedById ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
      state.rows.set(saved.projectId, saved);
      return saved;
    },
    async deleteByProjectId(_tx, projectId) {
      state.deleteCalls += 1;
      return state.rows.delete(projectId);
    },
  };

  const fakeTx = { tx: true } as unknown as Tx;
  const db = {
    transaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => fn(fakeTx),
  } as unknown as Db;

  const service = createPortalService(
    createPortalContext(
      resolvePortalDeps({
        db,
        repo,
        eventLog: {
          async emit(input): Promise<EventRecord> {
            state.emitted.push(input);
            return {
              id: state.emitted.length,
              type: input.type,
              source: input.source,
              ...(input.subject === undefined ? {} : { subject: input.subject }),
              payload: input.payload,
              occurredAt: input.occurredAt ?? T0.toISOString(),
            };
          },
        },
        projects: {
          list: async (caller) =>
            caller.isAdmin
              ? state.projects
              : state.projects.filter((project) => state.visibleForUser.has(project.id)),
          slugOf: async (projectId) =>
            state.projects.find((project) => project.id === projectId)?.slug,
          groupCoverageByProject: async () => state.groups,
          isProjectAdmin: async (projectId, userId) =>
            state.projectAdmins.get(projectId)?.has(userId) ?? false,
          listAdministeredProjectIds: async (userId) =>
            [...state.projectAdmins.entries()]
              .filter(([, admins]) => admins.has(userId))
              .map(([projectId]) => projectId)
              .sort(),
          viewerCoverageByProject: async () => state.viewers,
        },
        deploy: {
          listAllBindings: async () => state.bindings,
          deployedTargetOf: async (projectId) => state.targets.get(projectId),
        },
        servers: { factsOf: async (serverId) => state.servers.get(serverId) },
        now: () => T0,
      }),
    ),
  );

  return { state, service };
}

const config = (overrides: Partial<AppEntryConfig> = {}): AppEntryConfig => ({
  ...DEFAULT_ENTRY,
  ...overrides,
});

describe("门户用例（AP-05 至 AP-10）", () => {
  it("大厅只返可见+已部署+上架工程并默认推导 /<slug>/；管理台返全量与零组告警", async () => {
    const { service } = setup();

    const userApps = await service.listUserApps(USER);
    expect(userApps).toEqual([
      {
        projectId: PROJ_A,
        slug: "alpha",
        displayName: "Alpha",
        avatar: "A",
        icon: "",
        description: "",
        category: "",
        entryUrl: "/alpha/",
        entryMode: "subpath",
        health: "healthy",
        runningVersion: "1.2.3",
        deployedAt: T0.toISOString(),
        role: "user",
      },
    ]);

    const adminResult = await service.listAdminApps(ADMIN);
    if (adminResult.kind !== "ok") throw new Error("expected ok");
    const adminApps = adminResult.apps;
    expect(adminApps.map((item) => item.slug)).toEqual(["alpha", "beta", "gamma"]);
    expect(adminApps[0]).toMatchObject({
      deployed: true,
      groupCount: 1,
      directUserCount: 0,
      zeroGroupWarning: false,
      resolvedEntryUrl: "/alpha/",
      authority: { serverId: SRV_1, serverName: "prod-box", health: "healthy" },
    });
    expect(adminApps[1]).toMatchObject({
      deployed: true,
      groupCount: 0,
      directUserCount: 0,
      zeroGroupWarning: true,
      authority: { serverId: SRV_1, serverName: "prod-box", health: "unhealthy" },
    });
    expect(adminApps[2]).toMatchObject({
      deployed: false,
      groupCount: 0,
      directUserCount: 0,
      zeroGroupWarning: false,
      authority: null,
    });
  });

  it("两级管理员分权：普通用户被拒，工程管理员仅见所辖工程且可改写入口，直接用户消除零覆盖告警（2026-12-10 T-0115）", async () => {
    const { state, service } = setup({ viewers: new Map([[PROJ_B, 2]]) });
    expect(await service.listAdminApps(USER)).toEqual({ kind: "forbidden" });
    expect(await service.upsertEntry(USER, PROJ_B, config())).toEqual({ kind: "forbidden" });
    expect(await service.resetEntry(USER, PROJ_B)).toEqual({ kind: "forbidden" });

    const sub = await service.listAdminApps(PROJ_ADMIN);
    expect(sub).toEqual({
      kind: "ok",
      apps: [
        expect.objectContaining({ projectId: PROJ_B, directUserCount: 2, zeroGroupWarning: false }),
      ],
    });
    expect(await service.upsertEntry(PROJ_ADMIN, PROJ_A, config())).toEqual({ kind: "forbidden" });
    expect(
      await service.upsertEntry(PROJ_ADMIN, PROJ_B, config({ description: "自管" })),
    ).toMatchObject({
      kind: "ok",
    });
    expect(state.upsertCalls).toBe(1);
    expect(await service.resetEntry(PROJ_ADMIN, PROJ_B)).toEqual({ kind: "ok" });
  });

  it("历史上落库的不安全外链在大厅读面不透出，回退为 /<slug>/（AP-08）", async () => {
    const { state, service } = setup();
    state.rows.set(PROJ_A, {
      projectId: PROJ_A,
      entryMode: "external",
      subpath: "",
      effectiveSubpath: null,
      externalUrl: "http://public.example.com/",
      icon: "",
      description: "",
      category: "",
      published: true,
      sortOrder: 0,
      updatedById: ADMIN.id,
      createdAt: T0,
      updatedAt: T0,
    });

    const apps = await service.listUserApps(USER);
    expect(apps[0]?.entryMode).toBe("subpath");
    expect(apps[0]?.entryUrl).toBe("/alpha/");
  });

  it("子路径冲突检查覆盖其他工程的默认 slug 与自定义子路径，原工程改走外链后释放", async () => {
    const { service } = setup();
    // PROJ_B 默认占用 beta，PROJ_A 抢 beta 回 subpath_taken
    expect(await service.upsertEntry(ADMIN, PROJ_A, config({ subpath: "beta" }))).toEqual({
      kind: "subpath_taken",
    });

    // 把 PROJ_B 改到外链，释放 beta
    expect(
      await service.upsertEntry(
        ADMIN,
        PROJ_B,
        config({ entryMode: "external", externalUrl: "https://beta.example.com/" }),
      ),
    ).toMatchObject({ kind: "ok", resolvedEntryUrl: "https://beta.example.com/" });

    // 现在 PROJ_A 可以接手 beta
    expect(await service.upsertEntry(ADMIN, PROJ_A, config({ subpath: "beta" }))).toMatchObject({
      kind: "ok",
      resolvedEntryUrl: "/beta/",
    });

    // PROJ_B 再想回到默认子路径（effective=beta）时被 PROJ_A 占用
    expect(await service.upsertEntry(ADMIN, PROJ_B, config())).toEqual({ kind: "subpath_taken" });
  });

  it("并发唯一索引冲突（23505）翻为 subpath_taken；外键冲突（23503）翻为 not_found", async () => {
    const { state, service } = setup();
    state.failUpsert = new Error("duplicate", { cause: { code: "23505" } });
    expect(await service.upsertEntry(ADMIN, PROJ_A, config({ description: "x" }))).toEqual({
      kind: "subpath_taken",
    });

    state.failUpsert = new Error("fk", { cause: { code: "23503" } });
    expect(await service.upsertEntry(ADMIN, PROJ_A, config({ description: "x" }))).toEqual({
      kind: "not_found",
    });
  });

  it("原值重发与重置默认行不写库不发事件；实际变更发 portal.entry.updated（AP-10）", async () => {
    const { state, service } = setup();

    // 默认行重发默认配置 → 零写零事件
    expect(await service.upsertEntry(ADMIN, PROJ_A, config(), "req-0")).toMatchObject({
      kind: "ok",
      resolvedEntryUrl: "/alpha/",
    });
    expect(state.upsertCalls).toBe(0);
    expect(state.emitted).toHaveLength(0);

    // 默认行调 reset → 零删零事件
    expect(await service.resetEntry(ADMIN, PROJ_A, "req-1")).toEqual({ kind: "ok" });
    expect(state.deleteCalls).toBe(0);
    expect(state.emitted).toHaveLength(0);

    // 实际变更 → 写一次、发一条 reset=false 事件
    const custom = config({ icon: "globe", description: "门户说明", sortOrder: -2 });
    expect(await service.upsertEntry(ADMIN, PROJ_A, custom, "req-2")).toMatchObject({ kind: "ok" });
    expect(state.upsertCalls).toBe(1);
    expect(state.emitted).toEqual([
      {
        type: PORTAL_ENTRY_UPDATED,
        source: "portal",
        subject: PROJ_A,
        payload: {
          projectId: PROJ_A,
          actorId: ADMIN.id,
          entryMode: "subpath",
          published: true,
          reset: false,
        },
        occurredAt: T0.toISOString(),
        traceId: "req-2",
      },
    ]);

    // 原值重发 → 不再写库、不发事件
    expect(await service.upsertEntry(ADMIN, PROJ_A, custom, "req-3")).toMatchObject({ kind: "ok" });
    expect(state.upsertCalls).toBe(1);
    expect(state.emitted).toHaveLength(1);

    // reset 删除自定义行 → 发 reset=true；再次 reset 幂等不发
    expect(await service.resetEntry(ADMIN, PROJ_A, "req-4")).toEqual({ kind: "ok" });
    expect(state.deleteCalls).toBe(1);
    expect(state.emitted).toHaveLength(2);
    expect(state.emitted[1]?.payload).toMatchObject({ reset: true, published: true });

    expect(await service.resetEntry(ADMIN, PROJ_A, "req-5")).toEqual({ kind: "ok" });
    expect(state.deleteCalls).toBe(1);
    expect(state.emitted).toHaveLength(2);
  });
});
