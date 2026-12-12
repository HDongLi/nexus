import { describe, expect, it } from "vitest";
import {
  STALKER_BALL_KINDS,
  STALKER_EXECUTION_STAGES,
  STALKER_SUBITEM_KINDS,
  TERMINAL_BALL_HOLDER,
  advanceStalker,
  applyStalkerSteps,
  expireStalker,
  stalkerBallKindSchema,
  type AdvanceStalkerInput,
  type StalkerDirection,
  type StalkerGuardTuple,
  type StalkerMatrixState,
} from "./index.ts";

/**
 * DEMO 深化单测（2026-12-12 T-0135，设计 §3.1–§3.3）：球权只认组织责任主体、执行阶段正交、
 * 道义违约二分与子事务开卷。8×8 矩阵与马尔可夫核的不变量仍由 stalker.test.ts 锁定。
 */

const T_DEADLINE = "2026-12-10T11:00:00.000Z";
const T_BEFORE = "2026-12-10T10:30:00.000Z";
const T_AFTER = "2026-12-10T11:05:00.000Z";
const T_NEXT_DEADLINE = "2026-12-10T12:00:00.000Z";
const T_LATE = "2026-12-10T12:30:00.000Z";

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
    queryStreak: 0,
    hopCount: 0,
    maxHops: 3,
    breachedAt: null,
    resolution: null,
    executionStage: "idle",
    hasPledged: false,
    breachKind: null,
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

describe("@nexus/stalker DEMO 角色/执行管道剥离、道义违约二分与子事务开卷（T-0135）", () => {
  it("球权只剩 4 类组织责任主体 + none；Dr/Pl 默认球归 agent_role；执行阶段正交沿用、declare 归 idle", () => {
    expect(STALKER_BALL_KINDS).toEqual([
      "system_admin",
      "project_admin",
      "agent_role",
      "submitter",
      "none",
    ]);
    expect(STALKER_EXECUTION_STAGES).toEqual(["idle", "queued", "in_sandbox", "awaiting_child"]);
    expect(stalkerBallKindSchema.safeParse("project_queue").success).toBe(false);
    expect(stalkerBallKindSchema.safeParse("sandbox_session").success).toBe(false);

    const dr = advanceStalker(null, stepInput("directive", "down", { executionStage: "queued" }));
    expect(dr.ok && dr.next.ballWith.kind).toBe("agent_role");
    expect(dr.ok && dr.next.executionStage).toBe("queued");
    if (!dr.ok) return;
    const pl = advanceStalker(
      dr.next,
      stepInput("pledge", "up", { deadlineAt: T_NEXT_DEADLINE, executionStage: "in_sandbox" }),
    );
    expect(pl.ok && pl.next.ballWith.kind).toBe("agent_role");
    expect(pl.ok && pl.next.executionStage).toBe("in_sandbox");
    if (!pl.ok) return;
    const rp = advanceStalker(pl.next, stepInput("report", "up"));
    expect(rp.ok && rp.next.executionStage).toBe("in_sandbox");
    if (!rp.ok) return;
    const dc = advanceStalker(rp.next, stepInput("declare", "down"));
    expect(dc.ok && dc.next.executionStage).toBe("idle");
  });

  it("未立约超期锁 unaccepted_timeout，立约后超期锁 pledge_breach；hasPledged 永久为真，救援与再超期不改写违约性质", () => {
    const unaccepted = expireStalker(
      makeTuple("directive", { hasPledged: false, breachKind: null }),
      T_AFTER,
    );
    expect(unaccepted.ok && unaccepted.next.breachKind).toBe("unaccepted_timeout");
    expect(unaccepted.ok && unaccepted.next.hasPledged).toBe(false);

    const opened = advanceStalker(null, stepInput("pledge", "up", { deadlineAt: T_DEADLINE }));
    expect(opened.ok && opened.next.hasPledged).toBe(true);
    if (!opened.ok) return;
    // Pl → Rq → Dr：离开 pledge 后 hasPledged 仍为真
    const away = applyStalkerSteps(opened.next, [
      stepInput("request", "up"),
      stepInput("directive", "down"),
    ]);
    expect(away.ok && away.next.hasPledged).toBe(true);
    if (!away.ok) return;
    const breached = expireStalker(away.next, T_AFTER);
    expect(breached.ok && breached.next.breachKind).toBe("pledge_breach");
    if (!breached.ok) return;

    const rescuedThenLate = applyStalkerSteps(breached.next, [
      stepInput("directive", "down", { occurredAt: T_AFTER, deadlineAt: T_NEXT_DEADLINE }),
      { to: "expired", direction: "clock", occurredAt: T_LATE },
    ]);
    expect(rescuedThenLate.ok && rescuedThenLate.next.breachKind).toBe("pledge_breach");
    expect(rescuedThenLate.ok && rescuedThenLate.next.breachedAt).toBe(T_AFTER);

    // 先以未接单超时锁定，之后再立约并再次超期：仍保留首次违约性质
    const firstUnaccepted = applyStalkerSteps(makeTuple("directive", { hasPledged: false }), [
      { to: "expired", direction: "clock", occurredAt: T_AFTER },
      stepInput("directive", "down", { occurredAt: T_AFTER }),
      stepInput("pledge", "up", { occurredAt: T_AFTER, deadlineAt: T_NEXT_DEADLINE }),
      { to: "expired", direction: "clock", occurredAt: T_LATE },
    ]);
    expect(firstUnaccepted.ok && firstUnaccepted.next.hasPledged).toBe(true);
    expect(firstUnaccepted.ok && firstUnaccepted.next.breachKind).toBe("unaccepted_timeout");
  });

  it("子事务开卷：isSubitem 放行 request / query，拒绝其余；根任务仍禁止裸发 query", () => {
    expect(STALKER_SUBITEM_KINDS).toEqual(["request", "query"]);
    expect(advanceStalker(null, stepInput("query", "up")).ok).toBe(false);
    const subQuery = advanceStalker(null, stepInput("query", "up", { isSubitem: true }));
    expect(subQuery.ok && subQuery.next.queryStreak).toBe(1);
    expect(advanceStalker(null, stepInput("request", "up", { isSubitem: true })).ok).toBe(true);
    for (const state of ["opinion", "directive", "pledge", "report", "declare"] as const) {
      const res = advanceStalker(
        null,
        stepInput(state, state === "directive" || state === "declare" ? "down" : "up", {
          isSubitem: true,
          deadlineAt: T_DEADLINE,
        }),
      );
      expect(!res.ok && res.code, state).toBe("stalker_illegal_transition");
    }
  });
});
