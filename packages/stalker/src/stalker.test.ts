import { describe, expect, it } from "vitest";
import {
  STALKER_INITIAL_STATES,
  STALKER_MATRIX_STATES,
  STALKER_TRANSITION_MATRIX,
  TERMINAL_BALL_HOLDER,
  advanceStalker,
  applyStalkerSteps,
  computeMarkovAbsorptionMetrics,
  deriveClosureSteps,
  deriveStepsFromReceipt,
  deriveStepsFromTelemetry,
  expireStalker,
  stalkerReceiptPayloadSchema,
  type AdvanceStalkerInput,
  type StalkerDirection,
  type StalkerGuardTuple,
  type StalkerMatrixState,
} from "./index.ts";

const T0 = "2026-12-10T10:00:00.000Z";
const T_DEADLINE = "2026-12-10T11:00:00.000Z";
const T_BEFORE = "2026-12-10T10:30:00.000Z";
const T_AFTER = "2026-12-10T11:05:00.000Z";
const T_NEXT_DEADLINE = "2026-12-10T12:00:00.000Z";

function makeTuple(
  state: StalkerMatrixState,
  overrides: Partial<StalkerGuardTuple> = {},
): StalkerGuardTuple {
  return {
    state,
    ballWith:
      state === "declare"
        ? TERMINAL_BALL_HOLDER
        : { kind: "project_admin", targetId: "p-1", label: "工程管理员" },
    deadlineAt: state === "declare" ? null : T_DEADLINE,
    queryStreak: state === "query" ? 1 : 0,
    hopCount: 0,
    maxHops: 3,
    breachedAt: state === "expired" ? T_AFTER : null,
    resolution: state === "declare" ? "completed" : null,
    executionStage: "idle",
    hasPledged: state === "pledge",
    breachKind: state === "expired" ? "unaccepted_timeout" : null,
    ...overrides,
  };
}

function stepInput(
  to: StalkerMatrixState,
  direction: StalkerDirection,
  extra: Partial<AdvanceStalkerInput> = {},
): AdvanceStalkerInput {
  return { to, direction, occurredAt: T_BEFORE, ...extra };
}

function canonicalDirectionFor(from: StalkerMatrixState, to: StalkerMatrixState): StalkerDirection {
  if (to === "expired") return "clock";
  if (from === "expired" || to === "directive" || to === "declare") return "down";
  if (to === "opinion") return from === "query" ? "up" : "peer";
  return "up";
}

describe("@nexus/stalker 8×8 状态转移矩阵与五元组守卫", () => {
  it("显式锁死五条核心零元红线：Op→Op、Pl→Dc、Pl→Pl、Rq→Pl 与 Dc 全零封存行", () => {
    expect(STALKER_TRANSITION_MATRIX).toHaveLength(8);
    for (const row of STALKER_TRANSITION_MATRIX) expect(row).toHaveLength(8);
    expect(STALKER_TRANSITION_MATRIX[0]?.[0]).toBe(0); // A[Op, Op] = 0 禁口水对喷
    expect(STALKER_TRANSITION_MATRIX[4]?.[6]).toBe(0); // A[Pl, Dc] = 0 禁跳过汇报自判完结
    expect(STALKER_TRANSITION_MATRIX[4]?.[4]).toBe(0); // A[Pl, Pl] = 0 禁原地重发承诺刷死线
    expect(STALKER_TRANSITION_MATRIX[2]?.[4]).toBe(0); // A[Rq, Pl] = 0 禁未获指令擅自立约
    expect(STALKER_TRANSITION_MATRIX[6]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]); // Dc 行全零吸收
  });

  it("表驱动穷举 8×8 = 64 格转移：合法边 100% 放行、非法零元边 100% 拦截", () => {
    const EXPECTED_8X8: readonly (readonly (0 | 1)[])[] = [
      /* Op */ [0, 1, 1, 1, 1, 1, 1, 1],
      /* Qu */ [1, 1, 1, 0, 0, 1, 0, 1],
      /* Rq */ [0, 1, 1, 1, 0, 0, 1, 1],
      /* Dr */ [0, 1, 1, 1, 1, 1, 1, 1],
      /* Pl */ [0, 1, 1, 1, 0, 1, 0, 1],
      /* Rp */ [0, 1, 1, 1, 0, 0, 1, 1],
      /* Dc */ [0, 0, 0, 0, 0, 0, 0, 0],
      /* Ex */ [0, 0, 0, 1, 0, 0, 1, 0],
    ];
    expect(STALKER_TRANSITION_MATRIX).toEqual(EXPECTED_8X8);

    for (let r = 0; r < STALKER_MATRIX_STATES.length; r++) {
      const from = STALKER_MATRIX_STATES[r]!;
      for (let c = 0; c < STALKER_MATRIX_STATES.length; c++) {
        const to = STALKER_MATRIX_STATES[c]!;
        const res = advanceStalker(
          makeTuple(from),
          stepInput(to, canonicalDirectionFor(from, to), {
            occurredAt: to === "expired" ? T_AFTER : T_BEFORE,
            ...(to === "pledge" ? { deadlineAt: T_NEXT_DEADLINE } : {}),
          }),
        );
        expect(res.ok, `${from} -> ${to}`).toBe(EXPECTED_8X8[r]?.[c] === 1);
        if (!res.ok) {
          expect(res.code, `${from} -> ${to}`).toBe(
            from === "declare" ? "stalker_already_terminal" : "stalker_illegal_transition",
          );
        }
      }
    }
  });

  it("开卷首步（current === null）仅放行 opinion / directive / pledge / request 四态", () => {
    for (const state of STALKER_MATRIX_STATES) {
      const allowed = (STALKER_INITIAL_STATES as readonly string[]).includes(state);
      const dir: StalkerDirection =
        state === "directive" || state === "declare"
          ? "down"
          : state === "expired"
            ? "clock"
            : "up";
      const res = advanceStalker(
        null,
        stepInput(state, dir, {
          occurredAt: T0,
          ...(state === "pledge" ? { deadlineAt: T_DEADLINE } : {}),
        }),
      );
      expect(res.ok, `init -> ${state}`).toBe(allowed);
      if (!res.ok) {
        expect(res.code).toBe("stalker_illegal_transition");
        expect(res.expectedNext).toEqual(["opinion", "directive", "pledge", "request"]);
      }
    }
  });

  it("三维方向与权限切片：严禁 up/未过闸 peer 自判 declare，严禁非 clock 触发 expired，Ex 仅允 down 救援", () => {
    const rp = makeTuple("report");
    const upDc = advanceStalker(rp, stepInput("declare", "up", { gateVerified: true }));
    expect(!upDc.ok && upDc.code).toBe("stalker_unauthorized_direction");
    expect(advanceStalker(rp, stepInput("declare", "peer")).ok).toBe(false);
    expect(advanceStalker(rp, stepInput("declare", "peer", { gateVerified: true })).ok).toBe(true);

    const pl = makeTuple("pledge");
    expect(advanceStalker(pl, stepInput("expired", "down", { occurredAt: T_AFTER })).ok).toBe(
      false,
    );
    expect(expireStalker(pl, T_BEFORE).ok).toBe(false);

    const peerCloseEx = advanceStalker(
      makeTuple("expired"),
      stepInput("declare", "peer", { gateVerified: true, occurredAt: T_AFTER }),
    );
    expect(!peerCloseEx.ok && peerCloseEx.code).toBe("stalker_unauthorized_direction");
    expect(advanceStalker(makeTuple("opinion"), stepInput("directive", "up")).ok).toBe(false);
    expect(
      advanceStalker(
        makeTuple("directive"),
        stepInput("pledge", "down", { deadlineAt: T_NEXT_DEADLINE }),
      ).ok,
    ).toBe(false);
  });

  it("守卫计数器与死线不变量：连问 k_t < 2、纵向跳数 h_t < maxHops、延期法定回路与 breachedAt 永久锁死", () => {
    const missingDl = advanceStalker(
      makeTuple("directive"),
      stepInput("pledge", "up", { deadlineAt: null }),
    );
    expect(!missingDl.ok && missingDl.code).toBe("stalker_pledge_requires_deadline");

    const extSeq = applyStalkerSteps(makeTuple("pledge"), [
      stepInput("request", "up"),
      stepInput("directive", "down"),
      stepInput("pledge", "up", { deadlineAt: T_NEXT_DEADLINE }),
    ]);
    expect(extSeq.ok && extSeq.next.deadlineAt).toBe(T_NEXT_DEADLINE);
    expect(extSeq.ok && extSeq.next.hopCount).toBe(0); // Rq -> Dr 拍板继续不耗跳数

    // 连问守卫 k_t < 2：第 2 问后 expectedNext 动态剔除 query，第 3 问拦截，答复后归零
    const q1 = advanceStalker(makeTuple("opinion"), stepInput("query", "down"));
    expect(q1.ok && q1.next.queryStreak).toBe(1);
    expect(q1.ok && q1.expectedNext.includes("query")).toBe(true);
    if (!q1.ok) return;

    const q2 = advanceStalker(q1.next, stepInput("query", "up"));
    expect(q2.ok && q2.next.queryStreak).toBe(2);
    expect(q2.ok && q2.expectedNext).toEqual(["opinion", "request", "report"]);
    if (!q2.ok) return;

    const q3 = advanceStalker(q2.next, stepInput("query", "down"));
    expect(!q3.ok && q3.code).toBe("stalker_query_limit_exceeded");
    const answered = advanceStalker(q2.next, stepInput("opinion", "up"));
    expect(answered.ok && answered.next.queryStreak).toBe(0);

    // 跳数守卫 h_t < maxHops
    const hopRun = applyStalkerSteps(makeTuple("directive", { maxHops: 2 }), [
      stepInput("directive", "down"), // h = 1 (Dr -> Dr)
      stepInput("pledge", "up", { deadlineAt: T_NEXT_DEADLINE }),
      stepInput("report", "up"),
      stepInput("directive", "down"), // h = 2 (Rp -> Dr)
    ]);
    expect(hopRun.ok && hopRun.next.hopCount).toBe(2);
    expect(hopRun.ok && hopRun.expectedNext.includes("directive")).toBe(false);
    if (!hopRun.ok) return;
    const overHop = advanceStalker(hopRun.next, stepInput("directive", "down"));
    expect(!overHop.ok && overHop.code).toBe("stalker_hop_limit_exceeded");

    // 超期违约永久锁死 breachedAt，后续上级 Dr 救援并最终 Dc 完结亦永不擦除 breachedAt
    const breached = expireStalker(makeTuple("pledge"), T_AFTER);
    expect(breached.ok && breached.status).toBe("expired");
    expect(breached.ok && breached.isTerminal).toBe(false);
    if (!breached.ok) return;

    const rescued = applyStalkerSteps(breached.next, [
      stepInput("directive", "down", { occurredAt: T_AFTER }),
      stepInput("pledge", "up", { occurredAt: T_AFTER, deadlineAt: T_NEXT_DEADLINE }),
      stepInput("report", "up", { occurredAt: T_AFTER }),
      stepInput("declare", "down", { occurredAt: T_AFTER, resolution: "completed" }),
    ]);
    expect(rescued.ok && rescued.next.breachedAt).toBe(T_AFTER);
    expect(rescued.ok && rescued.next.deadlineAt).toBeNull();
    expect(rescued.ok && rescued.next.ballWith).toEqual(TERMINAL_BALL_HOLDER);
    expect(rescued.ok && rescued.isTerminal).toBe(true);
  });

  it("6 键回执融合与通用两步过闸引理：覆盖全部 7 个在途态零死角收口", () => {
    const parsedReceipt = stalkerReceiptPayloadSchema.parse({
      status: "blocked",
      report: "定位完成，候选修复已提交沙盒分支，请确认合入与发布",
      asks: [{ key: "release", title: "是否合入并发版", options: ["预览并合入", "废弃沙盒"] }],
      emits: [{ type: "patch.ready", object: "sandbox-1", summary: "修复空指针异常" }],
      text: null,
      audience: "user",
    });

    const pl = makeTuple("pledge");
    const blockedAsk = applyStalkerSteps(
      pl,
      deriveStepsFromReceipt({
        currentState: pl,
        receipt: parsedReceipt,
        hasCodeSandbox: true,
        occurredAt: T0,
      }),
    );
    expect(blockedAsk.ok && blockedAsk.next.state).toBe("request");
    expect(blockedAsk.ok && blockedAsk.status).toBe("blocked");

    const autoEscalate = deriveStepsFromReceipt({
      currentState: makeTuple("query", { queryStreak: 2 }),
      receipt: { status: "blocked", asksCount: 0 },
      hasCodeSandbox: true,
    });
    expect(autoEscalate[0]?.to).toBe("request");

    const codeDone = applyStalkerSteps(
      pl,
      deriveStepsFromReceipt({
        currentState: pl,
        receipt: { status: "done" },
        hasCodeSandbox: true,
        occurredAt: T0,
      }),
    );
    expect(codeDone.ok && codeDone.next.state).toBe("report");
    expect(codeDone.ok && codeDone.status).toBe("open");

    const lightSteps = deriveStepsFromReceipt({
      currentState: pl,
      receipt: { status: "done" },
      hasCodeSandbox: false,
      occurredAt: T0,
    });
    expect(lightSteps.map((s) => s.to)).toEqual(["report", "declare"]);
    expect(applyStalkerSteps(pl, lightSteps).ok).toBe(true);

    const failedRes = applyStalkerSteps(
      pl,
      deriveStepsFromReceipt({
        currentState: pl,
        receipt: { status: "failed" },
        hasCodeSandbox: true,
        occurredAt: T0,
      }),
    );
    expect(failedRes.ok && failedRes.status).toBe("blocked");

    const activeStates = [
      "opinion",
      "query",
      "request",
      "directive",
      "pledge",
      "report",
      "expired",
    ] as const;
    for (const activeState of activeStates) {
      const tuple = makeTuple(activeState, {
        queryStreak: activeState === "query" ? 2 : 0,
        hopCount: 3,
      });
      const steps = deriveClosureSteps(tuple, "rejected", T_AFTER);
      expect(steps.map((s) => s.to)).toEqual(
        activeState === "query" || activeState === "pledge" ? ["report", "declare"] : ["declare"],
      );
      const closed = applyStalkerSteps(tuple, steps);
      expect(closed.ok && closed.status, activeState).toBe("rejected");
    }

    const opened = applyStalkerSteps(
      null,
      deriveStepsFromTelemetry({
        currentState: null,
        kind: "kuma.service.down",
        projectId: "p-1",
        occurredAt: T0,
      }),
    );
    expect(opened.ok && opened.next.state).toBe("opinion");
    const recoveredFromPl = applyStalkerSteps(
      pl,
      deriveStepsFromTelemetry({
        currentState: pl,
        kind: "kuma.service.recovered",
        occurredAt: T_BEFORE,
      }),
    );
    expect(recoveredFromPl.ok && recoveredFromPl.status).toBe("completed");
  });

  it("吸收马尔可夫核：空样本/奇异纯内环安全回退，带返工回路链与解析闭式真值逐项吻合", () => {
    expect(computeMarkovAbsorptionMetrics([])).toMatchObject({
      computable: false,
      reason: "empty_samples",
    });

    const singular = computeMarkovAbsorptionMetrics([
      { from: "opinion", to: "query", count: 5 },
      { from: "query", to: "opinion", count: 5 },
    ]);
    expect(!singular.computable && singular.reason).toBe("singular_matrix");

    const m = computeMarkovAbsorptionMetrics([
      { from: "opinion", to: "directive", count: 10 },
      { from: "directive", to: "pledge", count: 15 },
      { from: "pledge", to: "report", count: 12 },
      { from: "pledge", to: "expired", count: 3 },
      { from: "report", to: "declare", count: 8 },
      { from: "report", to: "directive", count: 4 },
      { from: "expired", to: "directive", count: 2 },
    ]);
    expect(m.computable).toBe(true);
    if (!m.computable) return;
    expect(m.sampleSize).toBe(52);
    expect(m.expectedStepsByState.opinion).toBeCloseTo(53 / 11, 10);
    expect(m.expectedStepsByState.directive).toBeCloseTo(42 / 11, 10);
    expect(m.expectedStepsByState.pledge).toBeCloseTo(31 / 11, 10);
    expect(m.expectedStepsByState.report).toBeCloseTo(25 / 11, 10);
    expect(m.expectedStepsByState.query).toBeCloseTo(1, 10);
    expect(m.absorptionByState.opinion.declareProbability).toBeCloseTo(8 / 11, 10);
    expect(m.absorptionByState.opinion.expiredProbability).toBeCloseTo(3 / 11, 10);
    expect(m.absorptionByState.report.declareProbability).toBeCloseTo(10 / 11, 10);
    expect(m.absorptionByState.report.expiredProbability).toBeCloseTo(1 / 11, 10);
    expect(m.absorptionByState.query.observedSamples).toBe(0);
  });
});
