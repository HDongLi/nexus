import { describe, expect, it } from "vitest";
import {
  evaluationVerdictBadgeOf,
  extractApprovalRouteTarget,
  initialProposalDraftFrom,
  parseCooldownSecondsInput,
  reconcileProposalDraftOnNodesLoad,
  summarizeRuleVersionSnapshot,
  validateRouteProposalDraft,
} from "./cybernetics.ts";
import {
  WHY_LAYER_DESCRIPTORS,
  buildLiteratureCasesQuery,
  buildLiteratureIngestExample,
  feedbackVerdictBadgeOf,
  parseLiteratureSearch,
  parseLiteratureTokenDraft,
} from "./literature.ts";
import {
  STALKER_STATE_LABELS,
  formatDeadlineSummary,
  formatExpectedNext,
  resolveStalkerDeepLinks,
  stalkerNavBadgeOf,
  stalkerStateTone,
  summarizeMarkovMetrics,
} from "./stalker.ts";
import { explainWave3Failure } from "./wave3-failure.ts";

describe("stalker 纯逻辑（8×8 矩阵言行步、死线、深链与马尔可夫摘要）", () => {
  it("八态基中文标签与色调严格对应合法 StatusTone 四色", () => {
    expect(STALKER_STATE_LABELS).toEqual({
      opinion: "意见",
      query: "提问",
      request: "请示",
      directive: "指令",
      pledge: "承诺",
      report: "汇报",
      declare: "宣告",
      expired: "超期违约",
    });
    const toneOf = (
      matrixState: keyof typeof STALKER_STATE_LABELS,
      status: "working" | "blocked" | "expired" | "rejected",
      resolution: "rejected" | null = null,
    ) => stalkerStateTone({ matrixState, status, resolution });
    expect(toneOf("pledge", "working")).toBe("ok");
    expect(toneOf("request", "blocked")).toBe("warn");
    expect(toneOf("expired", "expired")).toBe("fail");
    expect(toneOf("declare", "rejected", "rejected")).toBe("neutral");

    expect(stalkerNavBadgeOf({ myBall: 0, overdue: 0 })).toBeNull();
    expect(stalkerNavBadgeOf({ myBall: 3, overdue: 0 })).toMatchObject({
      tone: "warn",
      label: "3",
    });
    expect(stalkerNavBadgeOf({ myBall: 2, overdue: 1 })).toMatchObject({
      tone: "fail",
      label: "3",
    });
  });

  it("格式化法定下句、死线剩余与违约时长及直达 /dev /feedback 深链", () => {
    expect(formatExpectedNext(["report", "request", "query"])).toBe("汇报 / 请示 / 提问");
    expect(formatExpectedNext([])).toBe("已封存（无后续言行步）");

    const nowMs = Date.parse("2026-12-11T02:00:00.000Z");
    const active = formatDeadlineSummary(
      { deadlineAt: "2026-12-11T02:45:00.000Z", breachedAt: null, isTerminal: false },
      nowMs,
    );
    expect(active.isBreached).toBe(false);
    expect(active.duration).toBe("剩余 45 分钟");

    const breached = formatDeadlineSummary(
      {
        deadlineAt: "2026-12-11T01:00:00.000Z",
        breachedAt: "2026-12-11T01:05:00.000Z",
        isTerminal: false,
      },
      nowMs,
    );
    expect(breached.isBreached).toBe(true);
    expect(breached.duration).toBe("已违约 55 分钟");

    const links = resolveStalkerDeepLinks(
      {
        projectId: "11111111-1111-4111-8111-111111111111",
        sandboxId: "22222222-2222-4222-8222-222222222222",
        sessionId: null,
        feedbackItemId: "33333333-3333-4333-8333-333333333333",
      },
      true,
    );
    expect(links).toEqual([
      {
        kind: "dev-sandbox",
        label: "前往沙盒工位",
        projectId: "11111111-1111-4111-8111-111111111111",
        sandboxId: "22222222-2222-4222-8222-222222222222",
      },
      { kind: "feedback", label: "前往意见分拣", to: "/feedback" },
    ]);
  });

  it("吸收马尔可夫摘要在空样本/奇异矩阵安全回退，可计算时输出六瞬态期望步数与办结率", () => {
    const empty = summarizeMarkovMetrics({
      computable: false,
      reason: "empty_samples",
      sampleSize: 0,
      fundamentalMatrix: null,
      expectedStepsByState: null,
      absorptionByState: null,
      transitionCounts8x8: [],
    });
    expect(empty.computable).toBe(false);
    if (!empty.computable) expect(empty.hint).toContain("样本积累中");

    const abs = (p: number) => ({
      declareProbability: p,
      expiredProbability: Number((1 - p).toFixed(2)),
      observedSamples: 2,
    });
    const ready = summarizeMarkovMetrics({
      computable: true,
      reason: null,
      sampleSize: 12,
      fundamentalMatrix: [],
      expectedStepsByState: {
        opinion: 3.2,
        query: 2.5,
        request: 2.0,
        directive: 2.1,
        pledge: 1.8,
        report: 1.0,
      },
      absorptionByState: {
        opinion: abs(0.9),
        query: abs(0.85),
        request: abs(0.92),
        directive: abs(0.95),
        pledge: abs(0.88),
        report: abs(1),
      },
      transitionCounts8x8: [],
    });
    expect(ready.computable).toBe(true);
    if (ready.computable) {
      expect(ready.cards).toHaveLength(6);
      expect(ready.cards[0]).toMatchObject({
        state: "opinion",
        label: "意见",
        expectedSteps: "3.2 步",
        declareRate: "90.0%",
        expiredRate: "10.0%",
      });
    }
  });
});

describe("literature & cybernetics & wave3-failure 纯逻辑", () => {
  it("文献馆多维检索参数、/why 四层描述符与 nx_lit_ 信号源令牌表单校验", () => {
    expect(parseLiteratureSearch({ q: "  kuma:service  ", tab: "why" })).toEqual({
      q: "kuma:service",
      tab: "why",
    });
    expect(
      buildLiteratureCasesQuery({
        q: "  掉线  ",
        projectId: "",
        source: "kuma-bridge",
        severity: "critical",
        feedbackVerdict: "untagged",
      }),
    ).toEqual({
      limit: 50,
      q: "掉线",
      source: "kuma-bridge",
      severity: "critical",
      feedbackVerdict: "untagged",
    });
    expect(WHY_LAYER_DESCRIPTORS.map((d) => d.title)).toEqual([
      "L1 触发信号",
      "L2 规则与熔断版本",
      "L3 球权与人工决策",
      "L4 回执与核销",
    ]);
    expect(feedbackVerdictBadgeOf("valid")).toEqual({ tone: "ok", label: "有效处置" });
    expect(feedbackVerdictBadgeOf("false_positive")).toEqual({ tone: "warn", label: "误报噪音" });

    const invalid = parseLiteratureTokenDraft({
      source: "Bad_Source",
      name: "  ",
      defaultProjectId: "",
      rateLimitPerMinute: "2000",
      dailyLimit: "0",
    });
    expect(invalid.parsed).toBeUndefined();
    expect(Object.keys(invalid.errors)).toEqual([
      "source",
      "name",
      "rateLimitPerMinute",
      "dailyLimit",
    ]);

    const valid = parseLiteratureTokenDraft({
      source: "kuma-bridge",
      name: "生产监控桥",
      defaultProjectId: "",
      rateLimitPerMinute: "60",
      dailyLimit: "",
    });
    expect(valid.parsed).toEqual({
      source: "kuma-bridge",
      name: "生产监控桥",
      defaultProjectId: null,
      rateLimitPerMinute: 60,
      dailyLimit: null,
    });
    expect(buildLiteratureIngestExample("http://127.0.0.1:4260").curl).toContain("nx_lit_");
  });

  it("控制芯核三道熔断标签、路由切换确认单校验与错误码翻译", () => {
    expect(evaluationVerdictBadgeOf("breaker_cooldown").label).toContain("冷却窗");
    expect(evaluationVerdictBadgeOf("breaker_hop_limit").tone).toBe("fail");
    expect(evaluationVerdictBadgeOf("breaker_in_flight").label).toContain("在途互斥");

    expect(
      extractApprovalRouteTarget({ providerSlug: "local-openai", model: "gpt-4.1", note: "容灾" }),
    ).toEqual({
      providerLabel: "local-openai",
      modelLabel: "gpt-4.1",
      note: "容灾",
    });
    expect(
      summarizeRuleVersionSnapshot({ enabled: true, cooldownSeconds: 900, requireApproval: false }),
    ).toBe("启用 · 冷却 900 秒 · 免审批自动执行");
    expect(parseCooldownSecondsInput("1800")).toEqual({ value: 1800 });
    expect(parseCooldownSecondsInput("99999").error).toBeDefined();

    const baseDraft = {
      targetNode: "local",
      capability: "text",
      providerId: "",
      providerSlug: "e2e-up",
      model: "gpt-4.1-mini",
      note: "主备切换",
      summary: "切换文本模型至备用节点",
    };
    expect(validateRouteProposalDraft(baseDraft).parsed).toEqual({
      ...baseDraft,
      providerId: null,
    });
    expect(
      validateRouteProposalDraft({ ...baseDraft, note: "x".repeat(121) }).errors.note,
    ).toContain("120");

    const sampleNodes = [
      {
        nodeId: "local",
        overallHealth: "healthy" as const,
        okProviders: 1,
        totalProviders: 1,
        defaultCapability: "text",
        strictModels: false,
        providers: [{ id: "p-1", slug: "prov-a", name: "供应商甲", models: ["m-1"] }],
        routes: [],
        observedAt: "2026-12-11T00:00:00.000Z",
        syncedAt: "2026-12-11T00:00:00.000Z",
      },
    ];
    const seededOnce = reconcileProposalDraftOnNodesLoad(
      initialProposalDraftFrom([]),
      sampleNodes,
      false,
    );
    expect(seededOnce.seeded).toBe(true);
    expect(seededOnce.draft.providerId).toBe("p-1");
    const afterUserCleared = reconcileProposalDraftOnNodesLoad(
      { ...seededOnce.draft, providerId: "", providerSlug: "", model: "custom-v2" },
      sampleNodes,
      seededOnce.seeded,
    );
    expect(afterUserCleared.draft.providerId).toBe("");
    expect(afterUserCleared.draft.model).toBe("custom-v2");

    expect(
      explainWave3Failure({
        status: 409,
        code: "cybernetics_approval_in_flight",
        message: "",
        requestId: "req-1",
      }).title,
    ).toContain("已有在途路由切换确认单");
  });
});
