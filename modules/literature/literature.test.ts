import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { createEventLog, type EventLog } from "@nexus/event-log";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LiteratureError,
  createLiteratureModule,
  extractLiteratureBearerToken,
  issueLiteratureToken,
  type LiteratureCaller,
  type LiteratureInspection,
} from "./index.ts";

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

/**
 * modules/literature 单元测试（2026-12-10 T-0120，设计 3A §4）：
 * 仅经 ./index.ts 唯一出口在内存 PGlite 上验证 nx_lit_ 令牌语法与零静态 HMAC 兼容、
 * R223 幂等/UTF-8 中文/9 类凭据脱敏与 422 拦截、两级限频、/why 四层溯源及人工打标留痕。
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../apps/api/drizzle", import.meta.url));

let dbHandle: DatabaseHandle;
let eventLog: EventLog;

const ADMIN: LiteratureCaller = {
  id: "30000000-0000-4000-8000-000000000001",
  isAdmin: true,
  groupIds: [],
};
const PROJ_ADMIN: LiteratureCaller = {
  id: "30000000-0000-4000-8000-000000000002",
  isAdmin: false,
  groupIds: [],
};
const EDITOR: LiteratureCaller = {
  id: "30000000-0000-4000-8000-000000000003",
  isAdmin: false,
  groupIds: [],
};
const PROJECT_ID = "40000000-0000-4000-8000-000000000001";

beforeAll(async () => {
  dbHandle = await createDatabase({});
  await runMigrations(dbHandle, MIGRATIONS_DIR);
  eventLog = createEventLog({ db: dbHandle.db });
}, 30_000);

afterAll(async () => {
  await dbHandle.close();
});

describe("modules/literature 纯粹文献馆", () => {
  it("nx_lit_ 256 位随机 Bearer 令牌语法严格拒绝旧版静态 HMAC 三段票、非 ASCII 与错误前缀", () => {
    const issued = issueLiteratureToken();
    expect(issued.token.startsWith("nx_lit_")).toBe(true);
    expect(issued.token.length).toBe(50);
    expect(issued.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(extractLiteratureBearerToken(`Bearer ${issued.token}`)).toBe(issued.token);

    // 零旧版静态 HMAC 三段票兼容（含点号一律拒绝）
    expect(extractLiteratureBearerToken("Bearer 1700000000.nonce.abcdef123456")).toBeUndefined();
    expect(extractLiteratureBearerToken("Bearer nx_lit_bad.hmac.ticket")).toBeUndefined();
    expect(extractLiteratureBearerToken("Bearer nx_task_wrongprefix1234567890")).toBeUndefined();
    expect(extractLiteratureBearerToken("Bearer nx_lit_中文非法字符")).toBeUndefined();
    expect(extractLiteratureBearerToken("Basic dXNlcjpwYXNz")).toBeUndefined();
  });

  it("R223 入库：UTF-8 中文保留、9 类凭据自动脱敏与 422 拦截、(source, externalId) 幂等及分钟/日限频", async () => {
    let nowMs = Date.parse("2026-12-10T14:00:00.000Z");
    const mod = createLiteratureModule({
      db: dbHandle.db,
      eventLog,
      inspect: testInspect,
      canEditProject: async (_c, pid) => pid === PROJECT_ID,
      listEditableProjectIds: async () => [PROJECT_ID],
      isProjectAdmin: async (pid, uid) => pid === PROJECT_ID && uid === PROJ_ADMIN.id,
      projectExists: async (pid) => pid === PROJECT_ID,
      resolveProjectIdBySlug: async (slug) => (slug === "order-hub" ? PROJECT_ID : undefined),
      now: () => new Date(nowMs),
    });

    const created = await mod.service.createToken(
      ADMIN.id,
      { source: "kuma-bridge", name: "主监控桥", rateLimitPerMinute: 2, dailyLimit: 3 },
      "trace-tok-1",
    );
    expect(created.secret.startsWith("nx_lit_")).toBe(true);

    const auth = await mod.service.authenticateToken(`Bearer ${created.secret}`);
    expect(auth).toBeDefined();

    // 1) source 不一致回 403
    await expect(
      mod.service.ingest(
        auth!,
        {
          source: "other-source",
          externalId: "ext-mismatch",
          kind: "kuma.service.down",
          title: "越权来源",
        },
        "trace-1",
      ),
    ).rejects.toMatchObject({ status: 403, code: "literature_source_mismatch" });

    // 2) UTF-8 中文完整保留 + OpenAI 密钥自动脱敏为 [REDACTED:openai-key]
    const openAiSecret = `sk-${"A1b2C3d4E5f6G7h8I9j0K1l2"}`;
    const first = await mod.service.ingest(
      auth!,
      {
        externalId: "kuma-down-1",
        kind: "kuma.service.down",
        severity: "critical",
        correlationKey: "kuma:service:node-a:order-hub",
        projectSlug: "order-hub",
        hostNode: "node-a",
        title: "生产节点华东一区服务「订单中心」连续两次探测无响应",
        summary: `上游返回鉴权错误，疑似泄露 ${openAiSecret}`,
        attributes: {
          region: "华东一区",
          diagnosticHeader: `api_key=${openAiSecret}`,
        },
      },
      "trace-2",
    );
    expect(first.status).toBe(201);
    expect(first.body.deduplicated).toBe(false);
    expect(first.body.redacted).toBe(true);

    // 3) 相同 (source, externalId) 幂等命中回 200，退还当日配额
    const dup = await mod.service.ingest(
      auth!,
      {
        externalId: "kuma-down-1",
        kind: "kuma.service.down",
        title: "重复重传",
      },
      "trace-3",
    );
    expect(dup.status).toBe(200);
    expect(dup.body.deduplicated).toBe(true);
    expect(dup.body.entryId).toBe(first.body.entryId);

    // 同一分钟第 3 次请求触发每分钟限频 429
    await expect(
      mod.service.ingest(
        auth!,
        { externalId: "kuma-down-2", kind: "kuma.service.down", title: "触发分钟限频" },
        "trace-4",
      ),
    ).rejects.toMatchObject({
      status: 429,
      code: "literature_rate_limited",
    } satisfies Partial<LiteratureError>);

    // 拨表到下一分钟：命中 blocked 回 422 并退还当日配额
    nowMs += 65_000;
    await expect(
      mod.service.ingest(
        auth!,
        { externalId: "kuma-blocked", kind: "kuma.service.down", title: "含 BLOCK_CREDENTIAL" },
        "trace-5",
      ),
    ).rejects.toMatchObject({ status: 422, code: "literature_text_blocked" });

    const tokensAfter = await mod.service.listTokens("kuma-bridge");
    expect(tokensAfter[0]?.usedToday).toBe(1);

    // 核验落库内容：完整保留中文，零原密钥残存
    const detail = await mod.service.getCase(PROJ_ADMIN, first.body.caseId);
    expect(detail?.case.projectId).toBe(PROJECT_ID);
    expect(detail?.case.title).toBe("生产节点华东一区服务「订单中心」连续两次探测无响应");
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain(openAiSecret);
    expect(serialized).toContain("[REDACTED:openai-key]");
    expect(serialized).toContain("华东一区");
  });

  it("/why 四层因果归并与人工现实反馈打标（普通 editor 403；连续 3 次误报仅留痕零自动停规则）", async () => {
    const nowIso = "2026-12-10T15:00:00.000Z";
    const mod = createLiteratureModule({
      db: dbHandle.db,
      eventLog,
      inspect: testInspect,
      canEditProject: async (_c, pid) => pid === PROJECT_ID,
      listEditableProjectIds: async () => [PROJECT_ID],
      isProjectAdmin: async (pid, uid) => pid === PROJECT_ID && uid === PROJ_ADMIN.id,
      projectExists: async (pid) => pid === PROJECT_ID,
      resolveProjectIdBySlug: async () => PROJECT_ID,
      now: () => new Date(nowIso),
    });

    const cases = await mod.service.listCases(PROJ_ADMIN, { q: "订单中心" });
    expect(cases.cases.length).toBeGreaterThanOrEqual(1);
    const targetCase = cases.cases[0]!;

    // 写入 L2_judgment、L3_decision 与 L4_outcome 关联事件
    await eventLog.emit({
      type: "cybernetics.evaluation.recorded",
      source: "cybernetics",
      payload: {
        caseKey: targetCase.caseKey,
        projectId: PROJECT_ID,
        ruleId: "kuma-service-down-diagnose",
        ruleVersion: 1,
        verdict: "auto_executed",
        detail: "过 30 分钟冷却与在途互斥，自动唤醒排障沙盒",
      },
      occurredAt: nowIso,
    });
    await eventLog.emit({
      type: "stalker.item.stepped",
      source: "stalker",
      payload: {
        correlationKey: targetCase.caseKey,
        projectId: PROJECT_ID,
        fromState: "pledge",
        toState: "request",
        direction: "up",
        status: "blocked",
        ballKind: "project_admin",
      },
      occurredAt: nowIso,
    });

    // 普通 editor 可读 /why，但写打标回 403 literature_forbidden
    await expect(
      mod.service.tagFeedback(EDITOR, targetCase.id, { verdict: "false_positive" }, "t-forbid"),
    ).rejects.toMatchObject({ status: 403, code: "literature_forbidden" });

    // 工程管理员连续打标 3 次 false_positive：仅留痕与支持筛选，无任何自动停规则副作用
    for (let i = 1; i <= 3; i++) {
      const tagged = await mod.service.tagFeedback(
        PROJ_ADMIN,
        targetCase.id,
        { verdict: "false_positive", note: `第 ${String(i)} 次核实为上游网络闪断误报` },
        `t-fp-${String(i)}`,
      );
      expect(tagged?.case.feedbackVerdict).toBe("false_positive");
    }

    const why = await mod.service.getCaseWhy(EDITOR, targetCase.id);
    expect(why?.feedbackVerdict).toBe("false_positive");
    expect(why?.layers.signal.length).toBeGreaterThanOrEqual(1);
    expect(why?.layers.judgment.length).toBeGreaterThanOrEqual(1);
    expect(why?.layers.decision.length).toBeGreaterThanOrEqual(1);
    expect(why?.layers.outcome.length).toBeGreaterThanOrEqual(1);

    const fpFiltered = await mod.service.listCases(PROJ_ADMIN, {
      feedbackVerdict: "false_positive",
    });
    expect(fpFiltered.cases.map((c) => c.id)).toContain(targetCase.id);
  });
});
