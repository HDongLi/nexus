import type { Db } from "@nexus/db";
import type { BindingShape } from "@nexus/deploy";
import type { ServerFacts } from "@nexus/servers";
import { createRealTimers } from "@nexus/timers";
import { describe, expect, it } from "vitest";
import { readMap, type ReadResult } from "./read.ts";
import type { DataMapRepo } from "./repo.ts";
import type { LocationRow } from "./schema.ts";
import type { BackupSummary, DataMapShape } from "./schemas.ts";
import {
  createDataMapContext,
  DEFAULT_TUNING,
  type Caller,
  type ResolvedDataMapDeps,
} from "./shared.ts";

/**
 * 读路径怎么拼（规格 DM-05、DM-20 到 DM-22、DM-30、DM-50；2026-12-04 T-0097）：依赖全是桩，只验拼法——
 * 哪些落点出现、没有行的落点怎么说、权威怎么标、排序、备份一地问谁。连服务器和读 git 不在这条路上
 * （桩里它们一被碰就抛，碰了用例就红）。
 */

const NOW = new Date("2026-12-04T01:00:00.000Z");
const STARTED = new Date("2026-12-04T00:59:00.000Z");
const MEASURED = new Date("2026-12-04T00:58:00.000Z");
const COMMIT = "a".repeat(40);

const caller: Caller = { id: "user-1", isAdmin: false, groupIds: [] };

const binding = (
  id: string,
  projectId: string,
  serverId: string,
  extra: Partial<BindingShape> = {},
): BindingShape =>
  ({
    id,
    projectId,
    serverId,
    enabled: true,
    deployedCommit: COMMIT,
    deployedAt: NOW,
    ...extra,
  }) as unknown as BindingShape;

const row = (bindingId: string, extra: Partial<LocationRow> = {}): LocationRow =>
  ({
    bindingId,
    projectId: "",
    serverId: "",
    deployedCommit: COMMIT,
    measuredAt: MEASURED,
    problem: "",
    declaration: { source: "deployed", commit: COMMIT, paths: [], reason: "" },
    paths: [],
    audit: { checkedAt: "", findings: [], reason: "" },
    updatedAt: NOW,
    ...extra,
  }) as LocationRow;

/** 读出来是 200 的那一种；不是就当场抛（断言里少写一层分支）。 */
function ok(result: ReadResult): DataMapShape {
  if ("kind" in result) throw new Error("应当回一份地图，却回了「没有这个工程」");
  return result;
}

interface World {
  projects?: ResolvedDataMapDeps["visibleProjects"];
  bindings?: BindingShape[];
  rows?: LocationRow[];
  startedAt?: Date | null;
  target?: { bindingId: string; serverId: string; port: number };
  backup?: ResolvedDataMapDeps["backup"];
}

interface Stage {
  read(projectId?: string): Promise<ReadResult>;
  /** 备份来源被问过的绑定编号（按先后）。 */
  asked: string[];
  /** 记下的 warn/error 的一句话（按先后）。 */
  warnings: string[];
  /** 问过名字的服务器编号。 */
  factsAsked: string[];
}

function staged(world: World): Stage {
  const asked: string[] = [];
  const warnings: string[] = [];
  const factsAsked: string[] = [];
  const repo: DataMapRepo = {
    locationsOf: async (_ex, ids) =>
      (world.rows ?? []).filter((candidate) => ids.includes(candidate.bindingId)),
    roundStartedAt: async () => world.startedAt ?? null,
    markRoundStarted: async () => undefined,
    recordMeasured: async () => undefined,
    recordAudited: async () => undefined,
  };
  const backup: ResolvedDataMapDeps["backup"] | undefined =
    world.backup === undefined
      ? undefined
      : async (input) => {
          asked.push(input.bindingId);
          return world.backup?.(input) ?? null;
        };
  const deps: ResolvedDataMapDeps = {
    db: {} as unknown as Db,
    repo,
    visibleProjects: world.projects ?? (async () => []),
    visibleBindings: async () => world.bindings ?? [],
    allBindings: async () => world.bindings ?? [],
    deployedTargetOf: async () => world.target,
    servers: {
      connectionOf: async () => {
        throw new Error("读路径不要连接档案");
      },
      factsOf: async (serverId) => {
        factsAsked.push(serverId);
        return { name: `server-${serverId}` } as unknown as ServerFacts;
      },
    },
    executor: {
      configured: true,
      run: () => Promise.reject(new Error("读路径不碰执行器")),
      upload: () => Promise.reject(new Error("读路径不传文件")),
      download: () => Promise.reject(new Error("读路径不取文件")),
    },
    git: { run: () => Promise.reject(new Error("读路径不跑 git")) },
    repoPathOf: (projectId) => projectId,
    timers: createRealTimers(),
    log: {
      warn: (_info, message) => warnings.push(message),
      error: (_info, message) => warnings.push(message),
    },
    now: () => NOW,
    tuning: DEFAULT_TUNING,
    ...(backup === undefined ? {} : { backup }),
  };
  const ctx = createDataMapContext(deps);
  return {
    read: (projectId) => readMap(ctx, caller, projectId),
    asked,
    warnings,
    factsAsked,
  };
}

const P1 = { id: "p-1", slug: "zeta", displayName: "Zeta" };
const P2 = { id: "p-2", slug: "alpha", displayName: "Alpha" };

describe("哪些工程出现（规格 DM-05）", () => {
  it("没给 projectId：回调用者看得见的全部工程；一个也看不见是一份空的地图，不是「没有这个工程」（2026-12-04 集成实弹：原先空清单走了 not_found，没工程的账号读地图吃了 404）", async () => {
    const none = staged({ projects: async () => [] });
    expect(ok(await none.read())).toEqual({ generatedAt: "", projects: [] });
  });

  it("给了 projectId：只回那一个工程；看不见的和不存在的一样是 not_found，且不问服务器的名字", async () => {
    const hidden = staged({
      projects: async () => [P1],
      bindings: [binding("b-1", "p-2", "s-1")],
    });
    expect(await hidden.read("p-2")).toEqual({ kind: "not_found" });
    expect(await hidden.read("no-such-project")).toEqual({ kind: "not_found" });
    expect(hidden.factsAsked).toEqual([]);
    const shown = ok(await staged({ projects: async () => [P1, P2] }).read("p-2"));
    expect(shown.projects.map((project) => project.projectId)).toEqual(["p-2"]);
  });

  it("工程按短名升序；落点按服务器名字升序、同名再按编号", async () => {
    const map = ok(
      await staged({
        projects: async () => [P1, P2],
        bindings: [
          binding("b-2", "p-1", "s-9"),
          binding("b-1", "p-1", "s-1"),
          binding("b-3", "p-2", "s-5"),
        ],
      }).read(),
    );
    expect(map.projects.map((project) => project.slug)).toEqual(["alpha", "zeta"]);
    expect(map.projects[1]?.locations.map((location) => location.serverName)).toEqual([
      "server-s-1",
      "server-s-9",
    ]);
    expect(map.projects[0]?.displayName).toBe("Alpha");
  });

  it("工程看得见、绑定不在调用者的清单里：这个落点不出现，库里留着它的行也不读出来", async () => {
    const map = ok(
      await staged({ projects: async () => [P1], bindings: [], rows: [row("b-hidden")] }).read(),
    );
    expect(map.projects[0]?.locations).toEqual([]);
    expect(map.projects[0]?.authority).toEqual({ state: "none", serverId: "", serverName: "" });
  });
});

describe("没有行的落点和有行的落点（设计 13 裁决 5）", () => {
  it("没发成过：declaration 是 not_deployed、deployedAt 和 measuredAt 是空串；发成过、还没有量到：unreadable 加「还没有量到这一处」", async () => {
    const map = ok(
      await staged({
        projects: async () => [P1],
        bindings: [
          // 绑定形状上的 deployedAt 是「带时区的串或空串」（发布模块 toBinding 拼好的）。
          binding("b-never", "p-1", "s-1", { deployedCommit: "", deployedAt: "" }),
          binding("b-pending", "p-1", "s-2", { deployedCommit: "b".repeat(40) }),
        ],
      }).read(),
    );
    const [never, pending] = map.projects[0]?.locations ?? [];
    expect(never).toMatchObject({
      bindingId: "b-never",
      serverId: "s-1",
      serverName: "server-s-1",
      enabled: true,
      deployedCommit: "",
      deployedAt: "",
      measuredAt: "",
      problem: "",
      paths: [],
      declaration: {
        source: "not_deployed",
        commit: "",
        paths: [],
        reason: "还没发成过，没有可读的声明",
      },
    });
    expect(pending?.declaration).toEqual({
      source: "unreadable",
      commit: "b".repeat(40),
      paths: [],
      reason: "还没有量到这一处，下一轮再试",
    });
    expect(pending?.measuredAt).toBe("");
    expect(pending?.audit).toEqual({ checkedAt: "", findings: [], reason: "" });
    expect(pending?.backup).toBeNull();
  });

  it("有行：measuredAt 是带时区的时间串（那一行没量到过就是空串），problem、paths、audit 原样来自那一行；落点正好十三个键", async () => {
    const paths = [
      {
        path: "data/app.db",
        kind: "file" as const,
        state: "present" as const,
        isDir: false,
        size: 4096,
        modifiedAt: NOW.toISOString(),
        sidecars: null,
        reason: "",
      },
    ];
    const audit = {
      checkedAt: NOW.toISOString(),
      findings: [{ name: "models", sizeBytes: 5 * 1024 * 1024 }],
      reason: "",
    };
    const map = ok(
      await staged({
        projects: async () => [P1],
        bindings: [binding("b-1", "p-1", "s-1"), binding("b-2", "p-1", "s-2")],
        rows: [
          row("b-1", { measuredAt: null, problem: "连不上这台服务器", paths, audit }),
          row("b-2", { problem: "" }),
        ],
      }).read(),
    );
    const [first, second] = map.projects[0]?.locations ?? [];
    expect(first).toMatchObject({ measuredAt: "", problem: "连不上这台服务器", paths, audit });
    expect(second?.measuredAt).toBe(MEASURED.toISOString());
    expect(Object.keys(second ?? {}).sort()).toEqual([
      "audit",
      "backup",
      "bindingId",
      "declaration",
      "deployedAt",
      "deployedCommit",
      "enabled",
      "isAuthority",
      "measuredAt",
      "paths",
      "problem",
      "serverId",
      "serverName",
    ]);
  });

  it("generatedAt 是最近一轮测量开始的时刻；一轮都没跑过是空串", async () => {
    expect(ok(await staged({ projects: async () => [P1] }).read()).generatedAt).toBe("");
    expect(
      ok(await staged({ projects: async () => [P1], startedAt: STARTED }).read()).generatedAt,
    ).toBe(STARTED.toISOString());
  });
});

describe("权威库怎么标（规格 DM-20 到 DM-22）", () => {
  it("isAuthority 只在权威那一处，authority 带那台服务器的编号和名字", async () => {
    const map = ok(
      await staged({
        projects: async () => [P1],
        bindings: [binding("b-1", "p-1", "s-1"), binding("b-2", "p-1", "s-2")],
        target: { bindingId: "b-2", serverId: "s-2", port: 8080 },
      }).read(),
    );
    expect(map.projects[0]?.authority).toEqual({
      state: "single",
      serverId: "s-2",
      serverName: "server-s-2",
    });
    expect(map.projects[0]?.locations.map((location) => location.isAuthority)).toEqual([
      false,
      true,
    ]);
  });

  it("推出来的权威不在调用者看得见的绑定里（比如那台服务器他看不见）：state 仍是 single，两个键是空串，没有一处是权威（规格 DM-05）", async () => {
    const gone = ok(
      await staged({
        projects: async () => [P1],
        bindings: [binding("b-1", "p-1", "s-1")],
        target: { bindingId: "b-unseen", serverId: "s-2", port: 8080 },
      }).read(),
    );
    expect(gone.projects[0]?.authority).toEqual({ state: "single", serverId: "", serverName: "" });
    expect(gone.projects[0]?.locations.map((location) => location.isAuthority)).toEqual([false]);
  });

  it("没有发成过的绑定：state 是 none；服务器的名字只问看得见的落点那些服务器", async () => {
    const world = staged({ projects: async () => [P1], bindings: [binding("b-1", "p-1", "s-1")] });
    const map = ok(await world.read());
    expect(map.projects[0]?.authority).toEqual({ state: "none", serverId: "", serverName: "" });
    expect(map.projects[0]?.locations[0]?.isAuthority).toBe(false);
    expect(world.factsAsked).toEqual(["s-1"]);
  });
});

describe("备份这一地（规格 DM-50、裁决 6）", () => {
  const summary: BackupSummary = {
    count: 3,
    latestAt: NOW.toISOString(),
    latestSize: 1024,
    lastFailedAt: "",
  };

  it("没接来源：每处 backup 是 null，谁也不问", async () => {
    const world = staged({ projects: async () => [P1], bindings: [binding("b-1", "p-1", "s-1")] });
    expect(ok(await world.read()).projects[0]?.locations[0]?.backup).toBeNull();
    expect(world.asked).toEqual([]);
  });

  it("接了来源：每处问一次（工程、服务器、绑定三个编号都给），回什么是什么；回 null 也是 null", async () => {
    const seen: unknown[] = [];
    const world = staged({
      projects: async () => [P1],
      bindings: [binding("b-1", "p-1", "s-1"), binding("b-2", "p-1", "s-2")],
      backup: async (input) => {
        seen.push(input);
        return input.bindingId === "b-1" ? summary : null;
      },
    });
    const map = ok(await world.read());
    expect(seen).toEqual([
      { projectId: "p-1", serverId: "s-1", bindingId: "b-1" },
      { projectId: "p-1", serverId: "s-2", bindingId: "b-2" },
    ]);
    expect(map.projects[0]?.locations.map((location) => location.backup)).toEqual([summary, null]);
  });

  it("来源抛错：这一处 backup 是 null、记一行 warn，别的落点照常；只问看得见的落点，报错原文不进地图", async () => {
    const world = staged({
      projects: async () => [P1],
      bindings: [binding("b-1", "p-1", "s-1"), binding("b-2", "p-1", "s-2")],
      rows: [row("b-1"), row("b-2")],
      backup: async (input) => {
        if (input.bindingId === "b-1")
          throw new Error("dz-backup-internal /srv/backups unreachable");
        return summary;
      },
    });
    const map = ok(await world.read());
    expect(map.projects[0]?.locations.map((location) => location.backup)).toEqual([null, summary]);
    expect(world.warnings).toEqual(["备份来源没有回话"]);
    expect(world.asked).toEqual(["b-1", "b-2"]);
    expect(JSON.stringify(map)).not.toContain("dz-backup-internal");
  });
});
