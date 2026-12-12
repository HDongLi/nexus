import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { createEventLog, type EventLog } from "@nexus/event-log";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CASE_TAXONOMY_UPDATED,
  LITERATURE_BUSINESS_DOMAIN_PRESETS,
  UNCLASSIFIED_BUSINESS_DOMAIN_FILTER,
  createLiteratureModule,
  type LiteratureCaller,
  type LiteratureInspection,
} from "./index.ts";

/**
 * 文献馆三层分类服务与内存 PGlite 持久化单元测试（2026-12-11 T-0125，设计 §3.2–§3.4 & §4.3）：
 * 仅经 ./index.ts 唯一出口验证门户业务域事务外继承、R223 objects 凭据安检与退配额、
 * 多锚点空 label 富化、两级管理员校准锁防自动覆盖及实时分面聚合隔离。
 */

const OPENAI_KEY_RE = /\bsk-[A-Za-z0-9_-]{16,}\b/g;
const testInspect: LiteratureInspection = (text) => {
  if (text.includes("BLOCK_CREDENTIAL")) {
    return { text, hits: [{ type: "blocked-secret", count: 1 }], verdict: "blocked" };
  }
  let count = 0;
  const redactedText = text.replace(OPENAI_KEY_RE, () => {
    count += 1;
    return "[REDACTED:openai-key]";
  });
  return count > 0
    ? { text: redactedText, hits: [{ type: "openai-key", count }], verdict: "redacted" }
    : { text, hits: [], verdict: "passed" };
};

const MIGRATIONS_DIR = fileURLToPath(new URL("../../apps/api/drizzle", import.meta.url));
let dbHandle: DatabaseHandle;
let eventLog: EventLog;

const ADMIN: LiteratureCaller = {
  id: "50000000-0000-4000-8000-000000000001",
  isAdmin: true,
  groupIds: [],
};
const PROJ_ADMIN: LiteratureCaller = {
  id: "50000000-0000-4000-8000-000000000002",
  isAdmin: false,
  groupIds: [],
};
const EDITOR: LiteratureCaller = {
  id: "50000000-0000-4000-8000-000000000003",
  isAdmin: false,
  groupIds: [],
};
const OUTSIDER: LiteratureCaller = {
  id: "50000000-0000-4000-8000-000000000004",
  isAdmin: false,
  groupIds: [],
};
const PROJ_SALES = "60000000-0000-4000-8000-000000000001";
const PROJ_RD = "60000000-0000-4000-8000-000000000002";

beforeAll(async () => {
  dbHandle = await createDatabase({});
  await runMigrations(dbHandle, MIGRATIONS_DIR);
  eventLog = createEventLog({ db: dbHandle.db });
}, 30_000);

afterAll(async () => {
  await dbHandle.close();
});

describe("PGlite 全链路归卷、R223 objects 凭据安检、两级管理员校准防覆盖与分面隔离", () => {
  it("门户业务域继承、多锚点空 label 富化、422 退配额、题材升格、校准锁死与分面计数精确闭合", async () => {
    const portalDomains = new Map<string, string>([[PROJ_SALES, "销售与合同"]]);
    let nowMs = Date.parse("2026-12-11T10:00:00.000Z");
    const mod = createLiteratureModule({
      db: dbHandle.db,
      eventLog,
      inspect: testInspect,
      canEditProject: async (c, pid) =>
        (c.id === PROJ_ADMIN.id || c.id === EDITOR.id) && (pid === PROJ_SALES || pid === PROJ_RD),
      listEditableProjectIds: async (c) => (c.id === OUTSIDER.id ? [] : [PROJ_SALES, PROJ_RD]),
      isProjectAdmin: async (pid, uid) => pid === PROJ_SALES && uid === PROJ_ADMIN.id,
      projectExists: async (pid) => pid === PROJ_SALES || pid === PROJ_RD,
      resolveProjectIdBySlug: async (slug) => (slug === "sales-hub" ? PROJ_SALES : undefined),
      resolveProjectBusinessDomain: async (pid) => portalDomains.get(pid),
      now: () => new Date(nowMs),
    });

    const tok = await mod.service.createToken(
      ADMIN.id,
      { source: "contract-probe", name: "合同探针", dailyLimit: 5 },
      "t-tok",
    );
    const auth = (await mod.service.authenticateToken(`Bearer ${tok.secret}`))!;

    // 1) R223 objects 命中高危凭据 → 422 且退还当日配额（usedToday 仍为 0）
    await expect(
      mod.service.ingest(
        auth,
        {
          externalId: "obj-blocked-1",
          kind: "contract.sync.check",
          title: "合同对账",
          objects: [{ objectType: "external", objectId: "CTR-1", label: "含 BLOCK_CREDENTIAL" }],
        },
        "t-blk",
      ),
    ).rejects.toMatchObject({ status: 422, code: "literature_text_blocked" });
    expect((await mod.service.listTokens("contract-probe"))[0]?.usedToday).toBe(0);

    // 2) R223 门户业务域继承（销售与合同）+ objects 凭据自动脱敏 + 二次事件补齐空 label 并升格题材
    const secretKey = `sk-${"Z9y8X7w6V5u4T3s2R1q0P9o8"}`;
    const first = await mod.service.ingest(
      auth,
      {
        externalId: "ctr-ev-1",
        kind: "contract.sync.started",
        correlationKey: "case:ctr:2026-089",
        projectSlug: "sales-hub",
        hostNode: "edge-node-01",
        title: "合同归档巡检启动",
        objects: [
          { objectType: "external", objectId: "CTR-2026-089", label: "" },
          { objectType: "external", objectId: "CTR-NOTE", label: `凭据 ${secretKey}` },
        ],
      },
      "t-1",
    );
    expect(first.status).toBe(201);
    expect(first.body.redacted).toBe(true);

    nowMs += 1_000;
    await mod.service.ingest(
      auth,
      {
        externalId: "ctr-ev-2",
        kind: "contract.sync.warn",
        severity: "warn",
        correlationKey: "case:ctr:2026-089",
        projectSlug: "sales-hub",
        title: "合同附件延迟告警",
        objects: [{ objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" }],
      },
      "t-2",
    );

    const beforeCal = (await mod.service.getCase(EDITOR, first.body.caseId))!.case;
    expect(beforeCal).toMatchObject({
      businessDomain: "销售与合同",
      intentGenre: "remediation",
      taxonomyOverridden: false,
    });
    expect(beforeCal.objects.map((o) => `${o.objectType}:${o.objectId}:${o.label}`)).toEqual(
      expect.arrayContaining([
        "external:CTR-2026-089:年度销售主合同",
        "external:CTR-NOTE:凭据 [REDACTED:openai-key]",
      ]),
    );

    // 3) 两级管理员校准权限、原值幂等与防自动覆盖锁
    for (const [caller, patch, status] of [
      [OUTSIDER, { intentGenre: "governance" as const }, 404],
      [EDITOR, { intentGenre: "governance" as const }, 403],
      [PROJ_ADMIN, { businessDomain: "法务\n违规" }, 400],
      [PROJ_ADMIN, { businessDomain: "BLOCK_CREDENTIAL" }, 422],
    ] as const) {
      await expect(
        mod.service.updateTaxonomy(caller, first.body.caseId, patch, "t-err"),
      ).rejects.toMatchObject({ status });
    }

    nowMs += 1_000;
    const calibrated = await mod.service.updateTaxonomy(
      PROJ_ADMIN,
      first.body.caseId,
      { businessDomain: "  法务与合规  ", intentGenre: "governance" },
      "t-cal-1",
    );
    expect(calibrated.case).toMatchObject({
      businessDomain: "法务与合规",
      intentGenre: "governance",
      taxonomyOverridden: true,
    });

    // 原值重发幂等：零重复审计事件
    await mod.service.updateTaxonomy(
      PROJ_ADMIN,
      first.body.caseId,
      { businessDomain: "法务与合规", intentGenre: "governance" },
      "t-cal-dup",
    );

    // 再次推入 critical 应急事件，分类保持锁定不被冲掉
    nowMs += 1_000;
    await mod.service.ingest(
      auth,
      {
        externalId: "ctr-ev-3",
        kind: "kuma.service.down",
        severity: "critical",
        correlationKey: "case:ctr:2026-089",
        projectSlug: "sales-hub",
        title: "下游节点掉线",
      },
      "t-3",
    );

    const whyView = (await mod.service.getCaseWhy(PROJ_ADMIN, first.body.caseId))!;
    expect(whyView.businessDomain).toBe("法务与合规");
    expect(whyView.intentGenre).toBe("governance");
    expect(whyView.taxonomyOverridden).toBe(true);
    const calEntries = whyView.layers.decision.filter((e) => e.eventType === CASE_TAXONOMY_UPDATED);
    expect(calEntries).toHaveLength(1);
    expect(calEntries[0]?.title).toBe("人工分类校准：法务与合规 · 治理");

    // 4) 补一条未归域孤立载体事件（仅 ADMIN 可见）并核验分面与检索
    await eventLog.emit({
      type: "stalker.item.stepped",
      source: "stalker",
      payload: {
        correlationKey: "global:unclassified:1",
        fromState: "opinion",
        toState: "directive",
      },
      occurredAt: new Date(nowMs + 2_000).toISOString(),
    });

    const adminFacets = await mod.service.getFacets(ADMIN, {});
    expect(adminFacets.byBusinessDomain.slice(0, 5).map((x) => x.businessDomain)).toEqual([
      ...LITERATURE_BUSINESS_DOMAIN_PRESETS,
    ]);
    expect(adminFacets.byBusinessDomain.find((x) => x.businessDomain === "法务与合规")?.count).toBe(
      1,
    );
    expect(adminFacets.byBusinessDomain.at(-1)?.businessDomain).toBe("");
    expect(adminFacets.byBusinessDomain.at(-1)?.count).toBeGreaterThanOrEqual(1);
    expect(adminFacets.byObjectType.external).toBe(1);

    const outsiderFacets = await mod.service.getFacets(OUTSIDER, {});
    expect(outsiderFacets.totalCases).toBe(0);

    const unclassifiedList = await mod.service.listCases(ADMIN, {
      businessDomain: UNCLASSIFIED_BUSINESS_DOMAIN_FILTER,
    });
    expect(unclassifiedList.cases.map((c) => c.caseKey)).toContain("global:unclassified:1");
  });
});
