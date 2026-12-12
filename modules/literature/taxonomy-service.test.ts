import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { createEventLog, type EventLog } from "@nexus/event-log";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CASE_PHASE_TRANSITIONED,
  CASE_TAXONOMY_UPDATED,
  LITERATURE_BUSINESS_DOMAIN_PRESETS,
  UNCLASSIFIED_BUSINESS_DOMAIN_FILTER,
  createLiteratureModule,
  type LiteratureCaller,
  type LiteratureInspection,
} from "./index.ts";

/**
 * 文献馆三层分类、首帧 origin_intent 双轨相变、多业务域数组与十类 nx:// 对象 PGlite 服务测试
 * （2026-12-11 T-0125，2026-12-12 T-0136）：
 * 仅经 ./index.ts 唯一出口验证相变审计条目落库与防重、多业务域共归属检索与分面、
 * 5×5 实证意图相变矩阵及 nx://<type>/<id> 精确穿透。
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
const MCP_SERVER_ID = "70000000-0000-4000-8000-000000000011";
const SKILL_ID = "70000000-0000-4000-8000-000000000012";

beforeAll(async () => {
  dbHandle = await createDatabase({});
  await runMigrations(dbHandle, MIGRATIONS_DIR);
  eventLog = createEventLog({ db: dbHandle.db });
}, 30_000);

afterAll(async () => {
  await dbHandle.close();
});

describe("PGlite 相变双轨、多业务域共归属、十类 nx:// 本体穿透与 5×5 相变矩阵", () => {
  it("完整验证 originIntent 首帧锁定、L2 相变留痕防重、跨工程多业务域合并、nx:// 穿透与 phaseMatrix", async () => {
    const portalDomains = new Map<string, string>([
      [PROJ_SALES, "销售与合同"],
      [PROJ_RD, "产品与研发"],
    ]);
    let nowMs = Date.parse("2026-12-12T10:00:00.000Z");
    const mod = createLiteratureModule({
      db: dbHandle.db,
      eventLog,
      inspect: testInspect,
      canEditProject: async (c, pid) =>
        (c.id === PROJ_ADMIN.id || c.id === EDITOR.id) && (pid === PROJ_SALES || pid === PROJ_RD),
      listEditableProjectIds: async (c) => (c.id === OUTSIDER.id ? [] : [PROJ_SALES, PROJ_RD]),
      isProjectAdmin: async (pid, uid) => pid === PROJ_SALES && uid === PROJ_ADMIN.id,
      projectExists: async (pid) => pid === PROJ_SALES || pid === PROJ_RD,
      resolveProjectIdBySlug: async (slug) =>
        slug === "sales-hub" ? PROJ_SALES : slug === "rd-kernel" ? PROJ_RD : undefined,
      resolveProjectBusinessDomain: async (pid) => portalDomains.get(pid),
      now: () => new Date(nowMs),
    });

    const tok = await mod.service.createToken(
      ADMIN.id,
      { source: "contract-probe", name: "合同探针", dailyLimit: 8 },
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

    // 2) 首帧建卷：originIntent = "evolution", businessDomain = "销售与合同", businessDomains = ["销售与合同"]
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

    // 3) 跨工程协同事件（rd-kernel -> 产品与研发）+ warn 升格为 remediation + 新增十类本体对象
    nowMs += 1_000;
    await mod.service.ingest(
      auth,
      {
        externalId: "ctr-ev-2",
        kind: "contract.sync.warn",
        severity: "warn",
        correlationKey: "case:ctr:2026-089",
        projectSlug: "rd-kernel",
        title: "合同附件延迟告警",
        objects: [
          { objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" },
          { objectType: "agent_role", objectId: "func:contract-audit", label: "合同审查岗" },
        ],
      },
      "t-2",
    );

    nowMs += 1_000;
    await eventLog.emit({
      type: "mcp-gateway.project.server.upserted",
      source: "mcp-gateway",
      payload: {
        caseKey: "case:ctr:2026-089",
        projectId: PROJ_SALES,
        serverId: MCP_SERVER_ID,
        slug: "contract-mcp",
        transport: "http",
        hasSecret: false,
        enabled: true,
        actorId: ADMIN.id,
        title: "挂载合同 MCP 服务",
        summary: "",
        severity: "info",
      },
      occurredAt: new Date(nowMs).toISOString(),
    });
    await eventLog.emit({
      type: "mcp-gateway.project.skill.upserted",
      source: "mcp-gateway",
      payload: {
        caseKey: "case:ctr:2026-089",
        projectId: PROJ_RD,
        skillId: SKILL_ID,
        slug: "clause-checker",
        enabled: true,
        actorId: ADMIN.id,
        title: "挂载条款校验技能",
        summary: "",
        severity: "info",
      },
      occurredAt: new Date(nowMs).toISOString(),
    });

    const beforeCal = (await mod.service.getCase(EDITOR, first.body.caseId))!.case;
    expect(beforeCal).toMatchObject({
      businessDomain: "销售与合同",
      businessDomains: ["销售与合同", "产品与研发"],
      originIntent: "evolution",
      intentGenre: "remediation",
      taxonomyOverridden: false,
    });
    expect(beforeCal.objects.map((o) => o.objectUri)).toEqual(
      expect.arrayContaining([
        `nx://project/${PROJ_SALES}`,
        `nx://project/${PROJ_RD}`,
        "nx://host/edge-node-01",
        "nx://external/CTR-2026-089",
        "nx://agent_role/func:contract-audit",
        `nx://mcp_server/${MCP_SERVER_ID}`,
        `nx://skill/${SKILL_ID}`,
      ]),
    );

    // 4) 按 objectUri 与跨工程多业务域检索均精确命中同一案卷
    const byUri = await mod.service.listCases(EDITOR, {
      objectUri: `nx://mcp_server/${MCP_SERVER_ID}`,
    });
    expect(byUri.cases.map((c) => c.id)).toEqual([first.body.caseId]);

    const bySecondaryDomain = await mod.service.listCases(EDITOR, {
      businessDomain: "产品与研发",
    });
    expect(bySecondaryDomain.cases.map((c) => c.id)).toContain(first.body.caseId);

    // 5) 两级管理员校准权限、保留 originIntent 首帧锁、主域置首合并与防自动覆盖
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
      businessDomains: ["法务与合规", "销售与合同", "产品与研发"],
      originIntent: "evolution",
      intentGenre: "governance",
      taxonomyOverridden: true,
    });

    await mod.service.updateTaxonomy(
      PROJ_ADMIN,
      first.body.caseId,
      { businessDomain: "法务与合规", intentGenre: "governance" },
      "t-cal-dup",
    );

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
    expect(whyView.businessDomains).toEqual(["法务与合规", "销售与合同", "产品与研发"]);
    expect(whyView.originIntent).toBe("evolution");
    expect(whyView.intentGenre).toBe("governance");
    expect(whyView.taxonomyOverridden).toBe(true);

    // 验证 L2_judgment 相变条目唯一不重且携带完整属性
    const phaseEntries = whyView.layers.judgment.filter(
      (e) => e.eventType === CASE_PHASE_TRANSITIONED,
    );
    expect(phaseEntries).toHaveLength(1);
    expect(phaseEntries[0]).toMatchObject({
      title: "意图相变升格：演进 → 纠偏",
      severity: "info",
      attributes: {
        originIntent: "evolution",
        fromGenre: "evolution",
        toGenre: "remediation",
        triggerEventType: "contract.sync.warn",
      },
    });

    const calEntries = whyView.layers.decision.filter((e) => e.eventType === CASE_TAXONOMY_UPDATED);
    expect(calEntries).toHaveLength(1);
    expect(calEntries[0]?.title).toBe("人工分类校准：法务与合规 · 治理");

    // 6) 补一条未归域孤立载体事件（仅 ADMIN 可见）并核验分面、10 键对象与 5×5 phaseMatrix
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
    expect(adminFacets.byBusinessDomain.find((x) => x.businessDomain === "销售与合同")?.count).toBe(
      1,
    );
    expect(adminFacets.byBusinessDomain.find((x) => x.businessDomain === "产品与研发")?.count).toBe(
      1,
    );
    expect(adminFacets.totalCases).toBe(3);
    expect(adminFacets.byBusinessDomain.at(-1)?.businessDomain).toBe("");
    expect(adminFacets.byBusinessDomain.at(-1)?.count).toBe(2);
    expect(adminFacets.byObjectType).toMatchObject({
      mcp_server: 1,
      skill: 1,
      agent_role: 1,
      external: 1,
    });
    // Case 0 (token.created): creation->creation; Case 1: evolution->governance; Case 2: evolution->evolution
    expect(adminFacets.phaseMatrix.escalatedCases).toBe(1);
    expect(adminFacets.phaseMatrix.counts5x5[0]).toEqual([1, 0, 0, 0, 0]);
    expect(adminFacets.phaseMatrix.counts5x5[1]).toEqual([0, 1, 0, 0, 1]);
    expect(adminFacets.phaseMatrix.probabilities5x5[1]).toEqual([0, 0.5, 0, 0, 0.5]);

    const outsiderFacets = await mod.service.getFacets(OUTSIDER, {});
    expect(outsiderFacets.totalCases).toBe(0);
    expect(outsiderFacets.phaseMatrix.escalatedCases).toBe(0);

    const unclassifiedList = await mod.service.listCases(ADMIN, {
      businessDomain: UNCLASSIFIED_BUSINESS_DOMAIN_FILTER,
    });
    expect(unclassifiedList.cases).toHaveLength(2);
    expect(unclassifiedList.cases.map((c) => c.caseKey)).toContain("global:unclassified:1");
  });
});
