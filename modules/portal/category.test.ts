import type { Db, Tx } from "@nexus/db";
import type { BindingShape, DeployedTarget } from "@nexus/deploy";
import type { EmitInput, EventRecord } from "@nexus/event-log";
import { describe, expect, it } from "vitest";
import { PORTAL_ENTRY_UPDATED } from "./events.ts";
import type { NewPortalEntry, PortalEntryRow, PortalRepo } from "./repo.ts";
import { LIMITS, sameEntryConfig, validateCategory, validateEntryConfig } from "./rules.ts";
import {
  appEntryConfigSchema,
  upsertAppEntryInputSchema,
  type UpsertAppEntryInput,
} from "./schemas.ts";
import { createPortalService } from "./service.ts";
import { DEFAULT_ENTRY, createPortalContext, resolvePortalDeps, type Caller } from "./shared.ts";

/**
 * 门户模块企业业务域分组纯规则与向后兼容幂等写入单测（2026-12-11 T-0123；规格 AP-02、AP-05、AP-10；设计 §2.2、§2.4）。
 */

const T0 = new Date("2026-12-11T00:00:00.000Z");
const ADMIN: Caller = { id: "10000000-0000-4000-8000-000000000001", isAdmin: true, groupIds: [] };
const USER: Caller = {
  id: "10000000-0000-4000-8000-000000000002",
  isAdmin: false,
  groupIds: ["20000000-0000-4000-8000-000000000001"],
};
const PROJ_A = "30000000-0000-4000-8000-000000000001";
const PROJ_B = "30000000-0000-4000-8000-000000000002";
const SRV_1 = "40000000-0000-4000-8000-000000000001";
const BIND_A = "50000000-0000-4000-8000-000000000001";
const BIND_B = "50000000-0000-4000-8000-000000000002";
const COMMIT = "a".repeat(40);

const sevenKeyDefault = (): Omit<UpsertAppEntryInput, "category"> => ({
  entryMode: "subpath",
  subpath: "",
  externalUrl: "",
  icon: "",
  description: "",
  published: true,
  sortOrder: 0,
});

function createHarness() {
  const rows = new Map<string, PortalEntryRow>();
  const emitted: EmitInput[] = [];
  let upsertCalls = 0;
  let deleteCalls = 0;

  const bindingOf = (id: string, projectId: string): BindingShape => ({
    id,
    projectId,
    serverId: SRV_1,
    enabled: true,
    autoRelease: false,
    deployedCommit: COMMIT,
    deployedAt: T0.toISOString(),
    ahead: false,
    health: "healthy",
    healthCheckedAt: T0.toISOString(),
    lastHealthyAt: T0.toISOString(),
    runningVersion: "1.0.0",
    deployedVersion: "1.0.0",
    lastReleaseId: "",
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
  });

  const repo: PortalRepo = {
    findByProjectId: async (_ex, projectId) => rows.get(projectId),
    findByEffectiveSubpath: async (_ex, effectiveSubpath) =>
      [...rows.values()].find((row) => row.effectiveSubpath === effectiveSubpath),
    listByProjectIds: async (_ex, projectIds) => {
      const want = new Set(projectIds);
      return [...rows.values()].filter((row) => want.has(row.projectId));
    },
    listAll: async () => [...rows.values()],
    async upsert(_tx, row: NewPortalEntry) {
      upsertCalls += 1;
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
      rows.set(saved.projectId, saved);
      return saved;
    },
    async deleteByProjectId(_tx, projectId) {
      deleteCalls += 1;
      return rows.delete(projectId);
    },
  };

  const fakeTx = { tx: true } as unknown as Tx;
  const db = {
    transaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => fn(fakeTx),
  } as unknown as Db;

  const projects = [
    { id: PROJ_A, slug: "alpha", displayName: "协同应用", avatar: "协" },
    { id: PROJ_B, slug: "beta", displayName: "核算应用", avatar: "核" },
  ];
  const targets = new Map<string, DeployedTarget>([
    [PROJ_A, { bindingId: BIND_A, serverId: SRV_1, port: 8000 }],
    [PROJ_B, { bindingId: BIND_B, serverId: SRV_1, port: 8001 }],
  ]);

  const service = createPortalService(
    createPortalContext(
      resolvePortalDeps({
        db,
        repo,
        eventLog: {
          async emit(input): Promise<EventRecord> {
            emitted.push(input);
            return {
              id: emitted.length,
              type: input.type,
              source: input.source,
              ...(input.subject === undefined ? {} : { subject: input.subject }),
              payload: input.payload,
              occurredAt: input.occurredAt ?? T0.toISOString(),
            };
          },
        },
        projects: {
          list: async () => projects,
          slugOf: async (projectId) => projects.find((item) => item.id === projectId)?.slug,
          groupCoverageByProject: async () => new Map([[PROJ_A, 1]]),
          isProjectAdmin: async () => false,
          listAdministeredProjectIds: async () => [],
          viewerCoverageByProject: async () => new Map(),
        },
        deploy: {
          listAllBindings: async () => [bindingOf(BIND_A, PROJ_A), bindingOf(BIND_B, PROJ_B)],
          deployedTargetOf: async (projectId) => targets.get(projectId),
        },
        servers: { factsOf: async () => ({ name: "prod-node", appRoot: "/srv/apps" }) },
        now: () => T0,
      }),
    ),
  );

  return {
    rows,
    emitted,
    counts: () => ({ upsertCalls, deleteCalls, events: emitted.length }),
    service,
  };
}

describe("业务域分组纯规则（validateCategory / sameEntryConfig，AP-02）", () => {
  it("常量与默认配置：categoryMax 为 32、DEFAULT_ENTRY.category 为空串", () => {
    expect(LIMITS.categoryMax).toBe(32);
    expect(DEFAULT_ENTRY.category).toBe("");
    expect(sameEntryConfig(DEFAULT_ENTRY, { ...DEFAULT_ENTRY })).toBe(true);
    expect(sameEntryConfig(DEFAULT_ENTRY, { ...DEFAULT_ENTRY, category: "运营与通用" })).toBe(
      false,
    );
  });

  it.each([
    ["空串", "", ""],
    ["纯半角空白规整为空串", "    ", ""],
    ["纯全角与不换行空白规整为空串", "\u3000\u00a0 ", ""],
    ["去除首尾空白并保留词内空格", "  研发 效能  ", "研发 效能"],
    ["五大预设：产品与研发", "产品与研发", "产品与研发"],
    ["五大预设：销售与合同", "销售与合同", "销售与合同"],
    ["五大预设：生产与质量", "生产与质量", "生产与质量"],
    ["五大预设：财务与人力", "财务与人力", "财务与人力"],
    ["五大预设：运营与通用", "运营与通用", "运营与通用"],
    ["恰好 32 个 ASCII 字符", "a".repeat(32), "a".repeat(32)],
    ["恰好 32 个汉字", "业".repeat(32), "业".repeat(32)],
    ["恰好 32 个四字节表情码点", "🧭".repeat(32), "🧭".repeat(32)],
    ["trim 前超 32、trim 后恰好 32 码点", `   ${"🧭".repeat(32)}   `, "🧭".repeat(32)],
  ])("%s → 通过并规整", (_label, raw, expected) => {
    expect(validateCategory(raw)).toEqual({ ok: true, value: expected });
    expect(validateEntryConfig({ ...DEFAULT_ENTRY, category: raw })).toEqual({ ok: true });
  });

  it.each([
    ["含 NUL (\\u0000)", "产品\u0000研发"],
    ["含 LF (\\n)", "产品\n研发"],
    ["含 CR (\\r)", "产品\r研发"],
    ["含 TAB (\\t)", "产品\t研发"],
    ["首尾含控制字符也不因 trim 放行", "\t产品与研发\n"],
    ["含 C0 控制字符 (\\u001f)", "产品\u001f研发"],
    ["含 DEL (\\u007f)", "产品\u007f研发"],
    ["含 C1 控制字符 (\\u0085)", "产品\u0085研发"],
    ["含行分隔符 (\\u2028)", "产品\u2028研发"],
    ["含段分隔符 (\\u2029)", "产品\u2029研发"],
    ["33 个 ASCII 字符", "a".repeat(33)],
    ["33 个汉字", "业".repeat(33)],
    ["33 个四字节表情码点", "🧭".repeat(33)],
  ])("%s → 拒绝并定位 field=category", (_label, raw) => {
    expect(validateCategory(raw).ok).toBe(false);
    expect(validateEntryConfig({ ...DEFAULT_ENTRY, category: raw })).toMatchObject({
      ok: false,
      kind: "invalid",
      field: "category",
    });
  });

  it("契约 Schema：PUT 请求体兼容 7 键与 8 键且禁额外键，输出 AppEntryConfig 强制 8 键", () => {
    expect(upsertAppEntryInputSchema.safeParse(sevenKeyDefault()).success).toBe(true);
    expect(
      upsertAppEntryInputSchema.safeParse({ ...sevenKeyDefault(), category: "销售与合同" }).success,
    ).toBe(true);
    expect(upsertAppEntryInputSchema.safeParse({ ...sevenKeyDefault(), extra: 1 }).success).toBe(
      false,
    );

    expect(appEntryConfigSchema.safeParse(sevenKeyDefault()).success).toBe(false);
    expect(appEntryConfigSchema.safeParse({ ...sevenKeyDefault(), category: "" }).success).toBe(
      true,
    );
  });
});

describe("省略 category 向后兼容与幂等写入真值表（设计 §2.4）", () => {
  it("真值表 1..5：省略不擦除、空白清空、仅改分组与仅分组行 DELETE 重置均发 5 键审计事件", async () => {
    const h = createHarness();

    // 场景 1a：未建行工程，7 键全默认且省略 category → 零写零事件，返回 category=""
    const s1a = await h.service.upsertEntry(ADMIN, PROJ_A, sevenKeyDefault(), "t-1a");
    expect(s1a).toEqual({ kind: "ok", entry: DEFAULT_ENTRY, resolvedEntryUrl: "/alpha/" });
    expect(h.counts()).toEqual({ upsertCalls: 0, deleteCalls: 0, events: 0 });

    // 场景 1b：未建行工程，7 键修改简介且省略 category → 写库 category="" 并发事件
    const s1b = await h.service.upsertEntry(
      ADMIN,
      PROJ_B,
      { ...sevenKeyDefault(), description: "旧脚本写入" },
      "t-1b",
    );
    expect(s1b).toMatchObject({
      kind: "ok",
      entry: { ...DEFAULT_ENTRY, description: "旧脚本写入", category: "" },
    });
    expect(h.counts()).toEqual({ upsertCalls: 1, deleteCalls: 0, events: 1 });

    // 场景 3：PROJ_A 仅配置带首尾空白的 category → 剥离空白写库并发 reset=false 事件；重发严格幂等
    const s3 = await h.service.upsertEntry(
      ADMIN,
      PROJ_A,
      { ...sevenKeyDefault(), category: "  销售与合同  " },
      "t-3",
    );
    expect(s3).toEqual({
      kind: "ok",
      entry: { ...DEFAULT_ENTRY, category: "销售与合同" },
      resolvedEntryUrl: "/alpha/",
    });
    expect(h.counts()).toEqual({ upsertCalls: 2, deleteCalls: 0, events: 2 });
    expect(h.emitted[1]).toMatchObject({
      type: PORTAL_ENTRY_UPDATED,
      subject: PROJ_A,
      traceId: "t-3",
      payload: {
        projectId: PROJ_A,
        actorId: ADMIN.id,
        entryMode: "subpath",
        published: true,
        reset: false,
      },
    });
    expect(Object.keys(h.emitted[1]?.payload as object).sort()).toEqual([
      "actorId",
      "entryMode",
      "projectId",
      "published",
      "reset",
    ]);

    // 原值（含未 trim 空白形态）重发 → 零写零事件
    await h.service.upsertEntry(
      ADMIN,
      PROJ_A,
      { ...sevenKeyDefault(), category: "  销售与合同 " },
      "t-3-idem",
    );
    expect(h.counts()).toEqual({ upsertCalls: 2, deleteCalls: 0, events: 2 });

    // 读面核验：PROJ_A 带 "销售与合同"，PROJ_B 带 ""
    const userApps = await h.service.listUserApps(USER);
    expect(userApps.map((app) => [app.slug, app.category])).toEqual([
      ["alpha", "销售与合同"],
      ["beta", ""],
    ]);
    const adminApps = await h.service.listAdminApps(ADMIN);
    if (adminApps.kind !== "ok") throw new Error("expected ok");
    expect(adminApps.apps.map((app) => [app.slug, app.entry.category])).toEqual([
      ["alpha", "销售与合同"],
      ["beta", ""],
    ]);

    // 场景 2a：存量 7 键调用方对已分组的 PROJ_A 重发原 7 键（省略 category）→ 保留分组且零写零事件
    const s2a = await h.service.upsertEntry(ADMIN, PROJ_A, sevenKeyDefault(), "t-2a");
    expect(s2a).toMatchObject({ kind: "ok", entry: { category: "销售与合同" } });
    expect(h.counts()).toEqual({ upsertCalls: 2, deleteCalls: 0, events: 2 });

    // 场景 2b：存量 7 键调用方更新 PROJ_A 的 sortOrder（省略 category）→ 更新 sortOrder 并保留既有分组
    const s2b = await h.service.upsertEntry(
      ADMIN,
      PROJ_A,
      { ...sevenKeyDefault(), sortOrder: 5 },
      "t-2b",
    );
    expect(s2b).toMatchObject({
      kind: "ok",
      entry: { category: "销售与合同", sortOrder: 5 },
    });
    expect(h.rows.get(PROJ_A)?.category).toBe("销售与合同");
    expect(h.counts()).toEqual({ upsertCalls: 3, deleteCalls: 0, events: 3 });

    // 场景 4：显式传空白串将 PROJ_A 分组清空为 ""，并把 sortOrder 改回 0
    const s4 = await h.service.upsertEntry(
      ADMIN,
      PROJ_A,
      { ...sevenKeyDefault(), category: "   ", sortOrder: 0 },
      "t-4",
    );
    expect(s4).toMatchObject({ kind: "ok", entry: { category: "", sortOrder: 0 } });
    expect(h.rows.get(PROJ_A)?.category).toBe("");
    expect(h.counts()).toEqual({ upsertCalls: 4, deleteCalls: 0, events: 4 });

    // 场景 5：仅自定义了 category 的行调 DELETE → 删行并发 reset=true 事件；再次 DELETE 零删零事件
    await h.service.upsertEntry(
      ADMIN,
      PROJ_A,
      { ...sevenKeyDefault(), category: "生产与质量" },
      "t-5-prep",
    );
    expect(h.counts()).toEqual({ upsertCalls: 5, deleteCalls: 0, events: 5 });

    expect(await h.service.resetEntry(ADMIN, PROJ_A, "t-5-del")).toEqual({ kind: "ok" });
    expect(h.counts()).toEqual({ upsertCalls: 5, deleteCalls: 1, events: 6 });
    expect(h.emitted[5]).toMatchObject({
      type: PORTAL_ENTRY_UPDATED,
      subject: PROJ_A,
      traceId: "t-5-del",
      payload: {
        projectId: PROJ_A,
        actorId: ADMIN.id,
        entryMode: "subpath",
        published: true,
        reset: true,
      },
    });

    expect(await h.service.resetEntry(ADMIN, PROJ_A, "t-5-del-again")).toEqual({ kind: "ok" });
    expect(h.counts()).toEqual({ upsertCalls: 5, deleteCalls: 1, events: 6 });
  });

  it("非法 category 调 upsertEntry 返回 invalid(field=category)，零写库零事件", async () => {
    const h = createHarness();
    const bad = await h.service.upsertEntry(
      ADMIN,
      PROJ_A,
      { ...sevenKeyDefault(), category: "销售\n合同" },
      "t-bad",
    );
    expect(bad).toMatchObject({ kind: "invalid", field: "category" });
    expect(h.counts()).toEqual({ upsertCalls: 0, deleteCalls: 0, events: 0 });
  });
});
