import { describe, expect, it } from "vitest";
import {
  STEP_ORDER,
  type Release,
  type ReleaseDetail,
  type ReleaseStep,
  type StepStatus,
} from "./deploy.ts";
import {
  CLEANUP_TAIL_MS,
  CLEANUP_TAIL_NOTE,
  IDLE_POLL_MS,
  PREFLIGHT_STALE_MS,
  RELEASE_POLL_MS,
  cleanupPending,
  cleanupTail,
  detailInterval,
  inFlightCleared,
  logInterval,
  preflightInterval,
  runningInterval,
  tracksRelease,
} from "./deploy-poll.ts";

// 服务器页发布那一半的节拍（lib/deploy-poll.ts）的单元测试，表驱动。2026-11-30 从 deploy.test.ts 拆出来：
// 收尾晚到的修复加了几条用例之后那个文件超了 400 行，测试跟着源文件分（deploy.ts / deploy-poll.ts）。
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const release = (patch: Partial<Release> = {}): Release => ({
  id: "r-1",
  projectId: "p-1",
  serverId: "s-1",
  serverName: "演示服务器",
  bindingId: "b-1",
  commit: COMMIT,
  trigger: "person",
  status: "succeeded",
  step: "cleanup",
  reason: "",
  switchedBack: false,
  // 这条之前的老记录：平台还没记收场是哪一种（T-0062 加的第十五个键）。
  failureKind: "",
  createdById: "u-1",
  startedAt: "2026-11-30T01:00:00.000Z",
  finishedAt: "2026-11-30T01:00:20.000Z",
  ...patch,
});

describe("节拍（规格 RL-68：发布的状态 2 秒内跟上，健康和待发布 5 秒内）", () => {
  const running = {
    ok: true as const,
    data: { releases: [release({ status: "running" })], nextCursor: "", hasMore: false },
  };
  const idle = {
    ok: true as const,
    data: { releases: [release()], nextCursor: "", hasMore: false },
  };

  it("在途清单：有在途的 2 秒，没有 5 秒；还没取回也按 5 秒", () => {
    expect(runningInterval(running)).toBe(RELEASE_POLL_MS);
    expect(runningInterval(idle)).toBe(IDLE_POLL_MS);
    expect(runningInterval(undefined)).toBe(IDLE_POLL_MS);
    expect(RELEASE_POLL_MS).toBe(2000);
    expect(IDLE_POLL_MS).toBe(5000);
  });

  /** 一条发布记录带七步：收尾那一步的结局单独给（没给就是「没轮到」），其余六步都通过。 */
  const detail = (
    patch: Partial<Release> = {},
    cleanup: StepStatus = "pending",
  ): ReleaseDetail => ({
    ...release(patch),
    steps: STEP_ORDER.map((name): ReleaseStep => ({
      name,
      status: name === "cleanup" ? cleanup : "passed",
      startedAt: "",
      finishedAt: "",
      reason: "",
    })),
  });
  const outcome = (record: ReleaseDetail) => ({ ok: true as const, data: { release: record } });
  const inFlight = detail({ status: "running", step: "health" });

  it("盯着的那条还要不要接着取：在跑取；成功且收尾有了结局停；成功且收尾没结局接着取；失败、被打断停（规格 RL-46、RL-68）", () => {
    const seen = 1_000_000;
    const table: [string, ReleaseDetail | undefined, number | undefined, number, boolean][] = [
      ["在跑", inFlight, undefined, 0, true],
      ["成功，收尾通过", detail({}, "passed"), seen, seen + 1, false],
      ["成功，收尾自己没成（也是有了结局）", detail({}, "failed"), seen, seen + 1, false],
      ["成功而收尾还没结局，头一次看到", detail(), undefined, seen, true],
      ["成功而收尾还没结局，上限之内接着取", detail(), seen, seen + CLEANUP_TAIL_MS - 1, true],
      ["成功而收尾还没结局，到了上限就停、照实显示", detail(), seen, seen + CLEANUP_TAIL_MS, false],
      ["失败：收尾没轮到也不等", detail({ status: "failed", step: "health" }), undefined, 0, false],
      ["被打断", detail({ status: "interrupted", step: "health" }), undefined, 0, false],
      ["还没取回", undefined, undefined, 0, false],
    ];
    for (const [name, record, tailSeenAt, now, expected] of table)
      expect(tracksRelease(record, now, tailSeenAt), name).toBe(expected);
    // 上限：收尾那一步后端的时限是 60 秒，给到 90 秒。
    expect(CLEANUP_TAIL_MS).toBe(90_000);
  });

  it("尾巴的判定回两样：还取不取、是不是因为上限到了才停（2026-12-01 退修件 (c)）；上限可注入", () => {
    const seen = 5_000;
    const table: [
      string,
      ReleaseDetail | undefined,
      number | undefined,
      number,
      boolean,
      boolean,
    ][] = [
      ["在跑：取，不是上限", inFlight, undefined, 0, true, false],
      ["成功，收尾没结局，头一次看到：取", detail(), undefined, seen, true, false],
      ["成功，收尾没结局，上限之内：取", detail(), seen, seen + 999, true, false],
      ["成功，收尾没结局，到了上限：停，是上限", detail(), seen, seen + 1_000, false, true],
      ["成功，收尾有了结局：停，不是上限", detail({}, "passed"), seen, seen + 1_000, false, false],
      [
        "失败：停，不是上限",
        detail({ status: "failed", step: "health" }),
        undefined,
        0,
        false,
        false,
      ],
      [
        "被打断：停，不是上限",
        detail({ status: "interrupted", step: "health" }),
        undefined,
        0,
        false,
        false,
      ],
      ["还没取回：停，不是上限", undefined, undefined, 0, false, false],
    ];
    for (const [name, record, tailSeenAt, now, keep, capped] of table)
      expect(cleanupTail(record, now, tailSeenAt, 1_000), name).toEqual({ keep, capped });
    // 同一条记录、同一个时刻：上限是缺省的 90 秒时还在取，注入成 1 秒就到顶。
    expect(cleanupTail(detail(), seen + CLEANUP_TAIL_MS - 1, seen)).toEqual({
      keep: true,
      capped: false,
    });
    expect(cleanupTail(detail(), seen + 1_000, seen, 1_000)).toEqual({ keep: false, capped: true });
    expect(tracksRelease(detail(), seen + 1_000, seen)).toBe(true);
  });

  it("上限到了那句解释：说清是收尾的结局没到、跟了多少秒、怎么办（点刷新）", () => {
    expect(CLEANUP_TAIL_NOTE).toContain("收尾的结局还没有到");
    expect(CLEANUP_TAIL_NOTE).toContain(`${String(CLEANUP_TAIL_MS / 1000)} 秒`);
    expect(CLEANUP_TAIL_NOTE).toContain("刷新");
  });

  it("在途清单从「有」变成「没有」才算一次收场（2026-12-01 审查 D-08）：头一次取到、取失败、还有在跑的都不算", () => {
    const empty = { releases: [], nextCursor: "", hasMore: false };
    const one = { releases: [release({ status: "running" })], nextCursor: "", hasMore: false };
    const two = {
      releases: [release({ id: "a", status: "running" }), release({ id: "b", status: "running" })],
      nextCursor: "",
      hasMore: false,
    };
    expect(inFlightCleared(one, empty)).toBe(true);
    expect(inFlightCleared(one, undefined)).toBe(false);
    expect(inFlightCleared(undefined, empty)).toBe(false);
    expect(inFlightCleared(empty, empty)).toBe(false);
    expect(inFlightCleared(empty, one)).toBe(false);
    // 还有一条在跑：没有「从有到无」。
    expect(inFlightCleared(two, one)).toBe(false);
  });

  it("收尾的结局晚于「成功」到（2026-11-30 整套并行实弹）：同一条记录接着取，结局到了才停", () => {
    expect(tracksRelease(inFlight, 0, undefined)).toBe(true);
    // 状态翻成成功，收尾还没轮到：接着取，并记下头一次看到的时刻。
    expect(tracksRelease(detail(), 2_000, undefined)).toBe(true);
    expect(tracksRelease(detail(), 4_000, 2_000)).toBe(true);
    // 收尾的结局到了：停。
    expect(tracksRelease(detail({}, "passed"), 6_000, 2_000)).toBe(false);
  });

  it("收尾有没有结局：按名字找那一步，没轮到就是还没有；真少了那一步也不当它有了结局", () => {
    expect(cleanupPending(detail())).toBe(true);
    expect(cleanupPending(detail({}, "passed"))).toBe(false);
    expect(cleanupPending(detail({}, "failed"))).toBe(false);
    const noCleanup = {
      ...detail(),
      steps: detail().steps.filter((step) => step.name !== "cleanup"),
    };
    expect(cleanupPending(noCleanup)).toBe(true);
  });

  it("盯着的那条的节拍：记录还取就 2 秒一轮，否则停；日志要把最后几行读完才停", () => {
    expect(detailInterval(outcome(inFlight))).toBe(RELEASE_POLL_MS);
    // 成功而收尾还没结局：头一次看到照样取；到了上限才停。
    expect(detailInterval(outcome(detail()))).toBe(RELEASE_POLL_MS);
    expect(detailInterval(outcome(detail()), 1_000_000, 1_000_000 + CLEANUP_TAIL_MS)).toBe(false);
    expect(detailInterval(outcome(detail({}, "passed")))).toBe(false);
    expect(detailInterval(undefined)).toBe(false);

    const page = (lines: number[]) => ({
      ok: true as const,
      data: {
        lines: lines.map((seq) => ({ seq, at: "2026-11-30T01:00:00.000Z", text: "一行" })),
        nextAfter: lines.at(-1) ?? 0,
        hasMore: false,
      },
    });
    expect(logInterval(undefined, false)).toBe(RELEASE_POLL_MS);
    expect(logInterval(page([]), true)).toBe(false);
    expect(logInterval(undefined, true)).toBe(false);
    expect(logInterval(page([1]), true)).toBe(RELEASE_POLL_MS);
  });

  it("确认卡里的预检结果：有了之后每 30 秒在后台重取；还没有的不定时取", () => {
    expect(preflightInterval(undefined)).toBe(false);
    expect(
      preflightInterval({
        ok: false,
        failure: { status: 0, code: "network_error", message: "", requestId: "x" },
        details: {},
      }),
    ).toBe(PREFLIGHT_STALE_MS);
    expect(PREFLIGHT_STALE_MS).toBe(30_000);
  });
});
