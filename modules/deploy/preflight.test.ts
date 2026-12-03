import { describe, expect, it } from "vitest";
import { evaluate } from "./preflight.ts";
import type { BindingRow } from "./repo.ts";
import type { DeployContext } from "./shared.ts";

/**
 * 预检里问「这个工程有几条在跑的数据工单」的那一句（发布规格 RL-38 的验收「桩抛错：500，不回 deployable 真」；
 * 设计 09「验证」；2026-12-03 审查 D-11 补）。不碰数据库：依赖全是桩，只验这一句抛了就往上抛、没接就不问。
 */

const PROJECT = "0123abcd-1111-2222-3333-444444444444";
const SERVER = "0123abcd-5555-6666-7777-888888888888";
const BINDING = {
  id: "0123abcd-9999-aaaa-bbbb-cccccccccccc",
  projectId: PROJECT,
  serverId: SERVER,
  enabled: true,
  deployedCommit: "a".repeat(40),
} as unknown as BindingRow;

/** 除了被测的那一句，别的依赖一律「不该走到这里」。 */
const refuses = (name: string) => async (): Promise<never> => {
  throw new Error(`不该走到这里：${name}`);
};

describe("预检问「在跑的数据工单」（规格 RL-38）", () => {
  it("只读查询抛错：evaluate 拒绝（往上抛、不吞，路由那边回 500），不会回一个 deployable", async () => {
    const ctx = {
      deps: {
        db: {},
        repo: { hasRunning: async () => false },
        runningDataJobs: async (): Promise<number> => {
          throw new Error("问数据工单模块的那一句没有成");
        },
        servers: { connectionOf: refuses("connectionOf"), factsOf: refuses("factsOf") },
        executor: { configured: true, run: refuses("run") },
        log: { warn: () => undefined, error: () => undefined },
      },
    } as unknown as DeployContext;
    await expect(evaluate(ctx, BINDING, "release")).rejects.toThrow("问数据工单模块的那一句没有成");
  });

  it("没接这一句（没装数据工单模块的装配）：等于没问，接着往下判", async () => {
    const ctx = {
      deps: {
        db: {},
        repo: { hasRunning: async () => false },
        runningDataJobs: undefined,
        servers: { connectionOf: async () => undefined, factsOf: async () => undefined },
        executor: { configured: true, run: refuses("run") },
        git: { run: refuses("git") },
        repoPathOf: () => "/repos/x.git",
        tuning: { connectTimeoutMs: 1 },
        log: { warn: () => undefined, error: () => undefined },
      },
    } as unknown as DeployContext;
    const view = await evaluate(ctx, BINDING, "release");
    expect(view.deployable).toBe(false);
    expect(view.reasons).not.toContain("data_job_in_flight");
  });

  it("问出来有在跑的：reasons 里有 data_job_in_flight、deployable 假", async () => {
    const ctx = {
      deps: {
        db: {},
        repo: { hasRunning: async () => false },
        runningDataJobs: async () => 1,
        servers: { connectionOf: async () => undefined, factsOf: async () => undefined },
        executor: { configured: true, run: refuses("run") },
        git: { run: refuses("git") },
        repoPathOf: () => "/repos/x.git",
        tuning: { connectTimeoutMs: 1 },
        log: { warn: () => undefined, error: () => undefined },
      },
    } as unknown as DeployContext;
    const view = await evaluate(ctx, BINDING, "release");
    expect(view.reasons[0]).toBe("data_job_in_flight");
    expect(view.deployable).toBe(false);
  });
});
