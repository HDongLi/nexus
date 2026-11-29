import { describe, expect, it } from "vitest";
import { computeSandboxState, type SandboxObservation } from "./sandbox-state.ts";
import { CONFLICT_INSTRUCTION, mergeCommitMessage } from "./merge.ts";
import { sandboxBranch } from "./sandbox-state.ts";

/**
 * 状态现算的次序表（规格 A-48 的验收，设计 04「验证」的状态行）：表驱动，不碰数据库、不起 git。
 * 九个状态各造一条，外加几条次序的边界（merged 判在 dirty 之前、冲突两态看落后数）。
 */

const BASE_TIME = new Date("2026-11-29T00:00:00.000Z");

/** 一条沙盒行的骨架：三个判状态用的时间戳，其余字段状态函数不看。 */
function row(overrides: {
  mergedAt?: Date | null;
  discardedAt?: Date | null;
  lastConflictAt?: Date | null;
}): { mergedAt: Date | null; discardedAt: Date | null; lastConflictAt: Date | null } {
  return {
    mergedAt: overrides.mergedAt ?? null,
    discardedAt: overrides.discardedAt ?? null,
    lastConflictAt: overrides.lastConflictAt ?? null,
  };
}

/** 一条观察的骨架：工作树在、git 全成、没有提交没有改动。 */
function obs(overrides: Partial<SandboxObservation> = {}): SandboxObservation {
  return {
    present: true,
    failed: false,
    ahead: 0,
    behind: 0,
    dirty: false,
    ...overrides,
  };
}

describe("沙盒状态怎么判（A-48 的次序表）", () => {
  const cases: Array<{
    name: string;
    row: { mergedAt: Date | null; discardedAt: Date | null; lastConflictAt: Date | null };
    obs: SandboxObservation;
    want: string;
  }> = [
    {
      name: "刚建好：工作树在、没有提交没有改动，idle",
      row: row({}),
      obs: obs({}),
      want: "idle",
    },
    {
      name: "有未合入的提交，ready",
      row: row({}),
      obs: obs({ ahead: 2 }),
      want: "ready",
    },
    {
      name: "只有未提交的改动，dirty",
      row: row({}),
      obs: obs({ dirty: true }),
      want: "dirty",
    },
    {
      name: "撞过冲突、落后默认分支，conflict",
      row: row({ lastConflictAt: BASE_TIME }),
      obs: obs({ behind: 1 }),
      want: "conflict",
    },
    {
      name: "撞过冲突、落后数归零，resolved",
      row: row({ lastConflictAt: BASE_TIME }),
      obs: obs({ behind: 0, ahead: 3 }),
      want: "resolved",
    },
    {
      name: "已合入（哪怕树没收走、还有改动）：merged 判在 dirty 之前",
      row: row({ mergedAt: BASE_TIME }),
      obs: obs({ dirty: true }),
      want: "merged",
    },
    {
      name: "已合入且字段算不出来：merged，不是 unknown",
      row: row({ mergedAt: BASE_TIME }),
      obs: obs({ failed: true, ahead: null, behind: null }),
      want: "merged",
    },
    {
      name: "工作树目录不在，missing（第一判，不用跑 git）",
      row: row({}),
      obs: obs({ present: false, ahead: null, behind: null }),
      want: "missing",
    },
    {
      name: "git 失败或超时，unknown、字段留空",
      row: row({}),
      obs: obs({ failed: true, ahead: null, behind: null }),
      want: "unknown",
    },
    {
      name: "已废弃，discarded（清单里不回，函数总管它）",
      row: row({ discardedAt: BASE_TIME }),
      obs: obs({ present: false }),
      want: "discarded",
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(computeSandboxState(c.row, c.obs)).toBe(c.want);
    });
  }

  it("废弃是终点：合入、冲突、git 出事都翻不了它", () => {
    const discarded = row({
      discardedAt: BASE_TIME,
      mergedAt: BASE_TIME,
      lastConflictAt: BASE_TIME,
    });
    expect(computeSandboxState(discarded, obs({ failed: true }))).toBe("discarded");
  });

  it("落后数算不出来时按冲突算（宁叫人点一次合入，不静默当解完）", () => {
    expect(computeSandboxState(row({ lastConflictAt: BASE_TIME }), obs({ behind: null }))).toBe(
      "conflict",
    );
  });
});

describe("合入的常量（A-50、A-52 的文案验收）", () => {
  it("合并提交的说明带短名和任务名", () => {
    expect(mergeCommitMessage("alpha", "fix-login")).toBe("sandbox(alpha): 合入任务沙盒 fix-login");
  });

  it("冲突指令说清并进、解冲突、三不（不推送、不变基、不动默认分支）", () => {
    expect(CONFLICT_INSTRUCTION).toContain("把默认分支并进自己的分支");
    expect(CONFLICT_INSTRUCTION).toContain("不推送");
    expect(CONFLICT_INSTRUCTION).toContain("不变基");
    expect(CONFLICT_INSTRUCTION).toContain("不动默认分支");
  });

  it("任务分支名带前缀", () => {
    expect(sandboxBranch("fix-login")).toBe("nexus-task/fix-login");
  });
});
