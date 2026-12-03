import { describe, expect, it } from "vitest";
import { createGate } from "./gate.ts";
import { ruleInspection } from "@nexus/sessions";

/**
 * 闸 × 模型层开关 × 方向 × 文本的全组合（规格 IN-07、IN-14、IN-22）：枚举配置的全部取值组合，各过一遍检查件——
 * 结论只有放行和脱敏两种（规则层不产生拦截），脱敏时文本一定不等于原文；闸关着只有放行。
 * 模型层的开关不进检查件：模型层不占请求路径（IN-22），它是事后问，对这里的结论没有影响。
 * 所以「模型层开关」那一维按构造不影响检查件——24 个组合里 12 个是重复的；留着是任务卡验收的字面
 * （「闸 × 模型层开关 × 方向 × 文本的全组合」），不是漏了什么（2026-12-03 审查 review-12 的观察一）。
 */

const PROJECT = "00000000-0000-4000-8000-000000000001";
const SECRET = "token ghp_abcdefghijklmnopqrstuvwxyz012345 过期了";

const TEXTS = [
  { name: "干净", text: "帮我把这段重构一下", redactable: false },
  { name: "带凭据", text: SECRET, redactable: true },
  { name: "空", text: "", redactable: false },
] as const;
const DIRECTIONS = ["in", "out"] as const;

describe("闸 × 模型层开关 × 方向 × 文本", () => {
  for (const enabled of [true, false]) {
    for (const modelEnabled of [true, false]) {
      for (const direction of DIRECTIONS) {
        for (const { name, text, redactable } of TEXTS) {
          it(`闸${enabled ? "开" : "关"} · 模型层${modelEnabled ? "开" : "关"} · ${direction} · ${name}`, () => {
            const inspect = createGate(() => ({ enabled }));
            const result = inspect(text, direction, PROJECT);
            // 结论只有两种：放行、脱敏（拦截留给测试桩，规则层不产生）
            expect(["passed", "redacted"]).toContain(result.verdict);
            if (!enabled) {
              // 闸关着：对一切文本放行，原文照返（IN-14）
              expect(result.verdict).toBe("passed");
              expect(result.text).toBe(text);
              expect(result.hits).toEqual([]);
              return;
            }
            if (redactable) {
              expect(result.verdict).toBe("redacted");
              expect(result.text).not.toBe(text);
              expect(result.text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz012345");
              expect(result.hits).toEqual([{ type: "github-token", count: 1 }]);
            } else {
              expect(result.verdict).toBe("passed");
              expect(result.text).toBe(text);
              expect(result.hits).toEqual([]);
            }
            // 闸开着就是规则层本身，和直接调规则层一字不差（IN-08：闸只包着它）
            expect(result).toEqual(ruleInspection(text, direction, PROJECT));
          });
        }
      }
    }
  }

  it("闸是同步读快照的：关了之后立刻放行，开回来同一条脱敏；不读库、不发请求", () => {
    const state = { enabled: true };
    const inspect = createGate(() => state);
    expect(inspect(SECRET, "in", PROJECT).verdict).toBe("redacted");
    state.enabled = false;
    expect(inspect(SECRET, "in", PROJECT)).toEqual({ text: SECRET, hits: [], verdict: "passed" });
    state.enabled = true;
    expect(inspect(SECRET, "in", PROJECT).verdict).toBe("redacted");
  });
});
