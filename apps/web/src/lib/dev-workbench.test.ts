import { describe, expect, it } from "vitest";
import type { DataLocation, ProjectData } from "./data-map.ts";
import type { Binding } from "./deploy.ts";
import {
  buildWorkbenchProjects,
  collapseRailIds,
  filterWorkbenchProjects,
  parseDevWorkbenchSearch,
  projectDataWarningsOf,
  projectReceiptsOf,
  resolveSelectedProjectId,
  summarizeWorkbench,
  unreadReceiptsByProject,
} from "./dev-workbench.ts";
import type { Project } from "./projects.ts";
import type { ColumnState, Receipt } from "./receipt-inbox.ts";
import type { ProjectState } from "./sessions.ts";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const ID_C = "33333333-3333-4333-8333-333333333333";
const ID_HIDDEN = "99999999-9999-4999-8999-999999999999";
const NOW = Date.parse("2026-12-07T12:00:00Z");

function makeProject(id: string, slug: string, displayName = ""): Project {
  return {
    id,
    slug,
    displayName,
    avatar: "",
    createdById: ID_A,
    createdAt: "2026-12-07T00:00:00Z",
    updatedAt: "2026-12-07T00:00:00Z",
  };
}

function makeOverview(projectId: string, overrides: Partial<ProjectState> = {}): ProjectState {
  return {
    projectId,
    session: null,
    activeSandboxes: 0,
    conflictSandboxes: 0,
    runningChats: 0,
    ...overrides,
  };
}

function makeBinding(projectId: string, overrides: Partial<Binding> = {}): Binding {
  return {
    id: `bind-${projectId}`,
    projectId,
    serverId: "44444444-4444-4444-8444-444444444444",
    enabled: true,
    autoRelease: false,
    deployedCommit: "abcdef1234567890",
    deployedAt: "2026-12-07T08:00:00Z",
    ahead: false,
    health: "healthy",
    healthCheckedAt: "2026-12-07T11:55:00Z",
    lastHealthyAt: "2026-12-07T11:55:00Z",
    runningVersion: "1.0.0",
    deployedVersion: "1.0.0",
    lastReleaseId: "",
    createdAt: "2026-12-07T00:00:00Z",
    updatedAt: "2026-12-07T00:00:00Z",
    ...overrides,
  };
}

function makeLocation(overrides: Partial<DataLocation> = {}): DataLocation {
  return {
    bindingId: "b-1",
    serverId: "s-1",
    serverName: "应用机一号",
    enabled: true,
    deployedCommit: "abcdef1234567890",
    deployedAt: "2026-12-07T08:00:00Z",
    isAuthority: true,
    measuredAt: "2026-12-07T11:50:00Z",
    problem: "",
    declaration: { source: "deployed", commit: "abcdef12", paths: [], reason: "" },
    paths: [],
    audit: { checkedAt: "2026-12-07T11:50:00Z", findings: [], reason: "" },
    backup: null,
    ...overrides,
  };
}

function makeProjectData(projectId: string, locations: DataLocation[]): ProjectData {
  return {
    projectId,
    slug: "demo",
    displayName: "示例工程",
    authority: { state: "single", serverId: "s-1", serverName: "应用机一号" },
    locations,
  };
}

function makeReceipt(seq: number, projectId: string, audience: Receipt["audience"]): Receipt {
  return {
    seq,
    sessionId: ID_A,
    projectId,
    sandboxId: null,
    audience,
    status: "done",
    report: `回执 #${String(seq)}`,
    asks: [],
    emits: [],
    text: null,
    at: "2026-12-07T11:00:00Z",
  };
}

function makeColumn(
  items: Receipt[],
  cursor: number,
  loaded = true,
): Pick<ColumnState, "loaded" | "items" | "cursor"> {
  return { loaded, items, cursor };
}

describe("parseDevWorkbenchSearch 与 resolveSelectedProjectId（DW-01、DW-07）", () => {
  it("只保留非空字符串 project 参数", () => {
    expect(parseDevWorkbenchSearch({ project: ID_A })).toEqual({ project: ID_A });
    expect(parseDevWorkbenchSearch({ project: "" })).toEqual({});
    expect(parseDevWorkbenchSearch({ project: 123 })).toEqual({});
    expect(parseDevWorkbenchSearch({})).toEqual({});
  });

  it("表驱动校验合法、不可见、非法 UUID 与空工程清单", () => {
    const list = [makeProject(ID_A, "alpha"), makeProject(ID_B, "beta")];
    expect(resolveSelectedProjectId(list, ID_B)).toBe(ID_B);
    expect(resolveSelectedProjectId(list, ID_HIDDEN)).toBe(ID_A);
    expect(resolveSelectedProjectId(list, "not-a-uuid")).toBe(ID_A);
    expect(resolveSelectedProjectId(list, undefined)).toBe(ID_A);
    expect(resolveSelectedProjectId([], ID_A)).toBeNull();
  });
});

describe("projectDataWarningsOf（DW-05、DW-12）", () => {
  it("正常落点、未声明路径和已停用落点不产生误报", () => {
    const clean = makeProjectData(ID_A, [
      makeLocation({ declaration: { source: "missing", commit: "", paths: [], reason: "" } }),
      makeLocation({
        enabled: false,
        problem: "停用服务器不可达",
        audit: {
          checkedAt: "",
          findings: [{ name: "tmp", sizeBytes: 1024 }],
          reason: "忽略",
        },
      }),
    ]);
    expect(projectDataWarningsOf(clean, NOW).total).toBe(0);
    expect(projectDataWarningsOf(undefined, NOW).total).toBe(0);
  });

  it("汇总测量失败、非法声明、路径异常、审计大目录与过期/失败备份", () => {
    const bad = makeProjectData(ID_A, [
      makeLocation({
        problem: "连不上这台服务器",
        declaration: { source: "invalid", commit: "abc", paths: [], reason: "数据声明不合形" },
        paths: [
          {
            path: "data/app.db",
            kind: "file",
            state: "missing",
            isDir: false,
            size: null,
            modifiedAt: "",
            sidecars: null,
            reason: "",
          },
          {
            path: "data/uploads",
            kind: "dir",
            state: "present",
            isDir: false,
            size: 12,
            modifiedAt: "",
            sidecars: null,
            reason: "",
          },
        ],
        audit: {
          checkedAt: "2026-12-07T11:50:00Z",
          findings: [{ name: "runtime-cache", sizeBytes: 50_000_000 }],
          reason: "",
        },
        backup: {
          count: 2,
          latestAt: "2026-12-05T00:00:00Z",
          latestSize: 2048,
          lastFailedAt: "2026-12-07T02:00:00Z",
        },
      }),
    ]);
    const result = projectDataWarningsOf(bad, NOW);
    expect(result.problemLocations).toBe(2);
    expect(result.pathIssues).toBe(2);
    expect(result.auditIssues).toBe(1);
    expect(result.backupIssues).toBe(2);
    expect(result.total).toBe(7);
    expect(result.reasons.length).toBeGreaterThanOrEqual(5);
  });
});

describe("回执统计与按工程裁剪（DW-05、DW-12）", () => {
  it("按工程汇总未读数并按序号倒序裁剪前 5 条", () => {
    const userCol = makeColumn(
      [
        makeReceipt(1, ID_A, "user"),
        makeReceipt(3, ID_A, "user"),
        makeReceipt(5, ID_A, "user"),
        makeReceipt(7, ID_B, "user"),
      ],
      2,
    );
    const platformCol = makeColumn(
      [
        makeReceipt(2, ID_A, "platform"),
        makeReceipt(4, ID_A, "platform"),
        makeReceipt(6, ID_A, "platform"),
        makeReceipt(8, ID_A, "platform"),
      ],
      4,
    );
    const unread = unreadReceiptsByProject(userCol, platformCol);
    expect(unread.get(ID_A)).toBe(4);
    expect(unread.get(ID_B)).toBe(1);

    const recentA = projectReceiptsOf(ID_A, userCol, platformCol, 5);
    expect(recentA.map((item) => item.receipt.seq)).toEqual([8, 6, 5, 4, 3]);
    expect(recentA.map((item) => item.unread)).toEqual([true, true, true, false, true]);
  });
});

describe("工作台聚合、筛选排序、汇总与窄屏折叠（DW-05、DW-06、DW-18）", () => {
  const projects = [
    makeProject(ID_A, "alpha-core", "核心应用"),
    makeProject(ID_B, "beta-worker", "后台任务"),
    makeProject(ID_C, "gamma-docs", "文档中心"),
  ];
  const overview: ProjectState[] = [
    makeOverview(ID_A, { activeSandboxes: 1, runningChats: 1 }),
    makeOverview(ID_B, {
      session: {
        id: "s-b",
        projectId: ID_B,
        kind: "main",
        name: "",
        assistant: "codex",
        sandboxId: "",
        status: "running",
        working: true,
        createdById: ID_A,
        createdAt: "2026-12-07T00:00:00Z",
        lastActivityAt: "2026-12-07T11:59:00Z",
        lastSeq: 3,
        lastExit: null,
        archivedAt: "",
      },
      activeSandboxes: 2,
      runningChats: 2,
    }),
    makeOverview(ID_C, { activeSandboxes: 1, conflictSandboxes: 1 }),
  ];
  const bindings: Binding[] = [
    makeBinding(ID_A, { health: "healthy", ahead: false }),
    makeBinding(ID_C, { health: "unhealthy", ahead: true }),
    makeBinding(ID_B, { enabled: false, health: "unreachable", ahead: true }),
  ];
  const dataMap: ProjectData[] = [
    makeProjectData(ID_A, [makeLocation()]),
    makeProjectData(ID_C, [makeLocation({ problem: "探测超时" })]),
  ];
  const unread = new Map<string, number>([[ID_C, 2]]);

  const rows = buildWorkbenchProjects({
    projects,
    overview,
    bindings,
    dataMap,
    unreadByProject: unread,
    now: NOW,
  });

  it("正确推导 isWorking、needsAttention 与全局摘要", () => {
    expect(rows[0]?.needsAttention).toBe(false);
    expect(rows[1]?.isWorking).toBe(true);
    expect(rows[1]?.needsAttention).toBe(false);
    expect(rows[2]?.needsAttention).toBe(true);
    expect(rows[2]?.unhealthyBindings).toBe(1);
    expect(rows[2]?.aheadBindings).toBe(1);

    expect(summarizeWorkbench(rows)).toEqual({
      totalProjects: 3,
      workingSessions: 1,
      runningChats: 3,
      activeSandboxes: 4,
      conflictSandboxes: 1,
      unhealthyBindings: 1,
      aheadBindings: 1,
      dataWarningProjects: 1,
      attentionProjects: 1,
    });
  });

  it("按需关注优先、其次在干活排序，并支持筛选与大小写不敏感搜索", () => {
    const ordered = filterWorkbenchProjects(rows, "all", "");
    expect(ordered.map((row) => row.project.id)).toEqual([ID_C, ID_B, ID_A]);

    expect(filterWorkbenchProjects(rows, "working", "").map((r) => r.project.id)).toEqual([ID_B]);
    expect(filterWorkbenchProjects(rows, "attention", "").map((r) => r.project.id)).toEqual([ID_C]);
    expect(filterWorkbenchProjects(rows, "all", "BETA").map((r) => r.project.id)).toEqual([ID_B]);
    expect(filterWorkbenchProjects(rows, "all", "核心").map((r) => r.project.id)).toEqual([ID_A]);
  });

  it("窄屏超过 5 项时始终保留当前选中工程与前 4 项", () => {
    const many = [1, 2, 3, 4, 5, 6, 7].map((n) => {
      const id = `00000000-0000-4000-8000-00000000000${String(n)}`;
      return buildWorkbenchProjects({
        projects: [makeProject(id, `p-${String(n)}`)],
        overview: undefined,
        bindings: undefined,
        dataMap: undefined,
        unreadByProject: new Map(),
      })[0]!;
    });
    const seventhId = many[6]!.project.id;
    const collapsed = collapseRailIds(many, seventhId, 5);
    expect(collapsed.hiddenCount).toBe(2);
    expect(collapsed.visibleIds.size).toBe(5);
    expect(collapsed.visibleIds.has(seventhId)).toBe(true);
    expect(collapsed.visibleIds.has(many[0]!.project.id)).toBe(true);
    expect(collapsed.visibleIds.has(many[3]!.project.id)).toBe(true);
    expect(collapsed.visibleIds.has(many[4]!.project.id)).toBe(false);
  });
});
