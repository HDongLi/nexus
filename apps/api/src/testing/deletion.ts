import type { Db } from "@nexus/db";
import {
  eraseRepository,
  type EraseRepository,
  type EraseResult,
  type EraseStep,
  type ProjectDeletionChecks,
} from "@nexus/projects";
import { renameRepository } from "@nexus/projects";
import { sql } from "drizzle-orm";
import type { Composed } from "../compose.ts";
import { call, type Reply } from "./kit.ts";

/**
 * 删除工程集成测试的公用件（2026-12-02，T-0078）：发一次删除、三句查询的桩、删目录那一步的桩、
 * 六张表的行数。只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

/** 挡着的五种情形（规格 P-41），次序照表。 */
export const DELETE_BLOCKERS = [
  "session_running",
  "sandbox_active",
  "task_open",
  "binding_enabled",
  "release_in_flight",
] as const;

/** 发一次删除。 */
export function remove(
  app: Composed["app"],
  cookie: string,
  projectId: string,
  requestId?: string,
): Promise<Reply> {
  return call(app, `/api/v1/projects/${projectId}`, {
    method: "DELETE",
    cookie,
    ...(requestId === undefined ? {} : { requestId }),
  });
}

/** 409 的回应里的 reasons；形状不对就把回应摊开。 */
export function reasonsOf(reply: Reply): string[] {
  const reasons = reply.error?.details?.reasons;
  if (!Array.isArray(reasons)) {
    throw new Error(
      `回应里没有 details.reasons：${String(reply.status)} ${JSON.stringify(reply.body)}`,
    );
  }
  return reasons as string[];
}

/** 三句查询各自回的数（缺省都是 0：什么都挡不住）。 */
export interface CheckCounts {
  runningSessions?: number;
  activeSandboxes?: number;
  openTasks?: number;
  enabledBindings?: number;
  runningReleases?: number;
}

/**
 * 删除前的三句查询的桩（规格 P-42 的「把检查换成恒回『没有』的桩」）：回固定的数、记下每一句问的工程编号；
 * 要让某一句抛错，换掉 checks 上那个方法就行。缺省是生产接线的那些查询，所以验「只读库」时不要用它。
 */
export function stubChecks(counts: CheckCounts = {}): {
  checks: ProjectDeletionChecks;
  calls: string[];
} {
  const calls: string[] = [];
  const full = {
    runningSessions: 0,
    activeSandboxes: 0,
    openTasks: 0,
    enabledBindings: 0,
    runningReleases: 0,
    ...counts,
  };
  return {
    calls,
    checks: {
      async sessions(projectId) {
        calls.push(`sessions:${projectId}`);
        return { runningSessions: full.runningSessions, activeSandboxes: full.activeSandboxes };
      },
      async bindings(projectId) {
        calls.push(`bindings:${projectId}`);
        return { enabledBindings: full.enabledBindings, runningReleases: full.runningReleases };
      },
      async tasks(projectId) {
        calls.push(`tasks:${projectId}`);
        return { openTasks: full.openTasks };
      },
    },
  };
}

/**
 * 删仓库目录那一步的替身（规格 P-43 的验收靠它，不在操作系统上造「删不掉的目录」）：
 * 记下每次调用，底下照真实现做；设了 fail 就在那一步故意失败——改名失败时什么都不动，
 * 删除失败时真改了名再失败（留下 `<编号>.git.deleted-<时间戳>`，和真件失败时留下的一样）。
 */
export function stubErase(fail?: EraseStep): EraseRepository & {
  calls: Array<{ root: string; id: string; timestamp: number }>;
} {
  const stub = {
    calls: [] as Array<{ root: string; id: string; timestamp: number }>,
    async run(input: { root: string; id: string; timestamp: number }): Promise<EraseResult> {
      stub.calls.push({ ...input });
      if (fail === "rename") return { ok: false, step: "rename", err: new Error("桩：改名失败") };
      if (fail === "remove") {
        const renamed = await renameRepository(input.root, input.id, input.timestamp);
        return renamed
          ? { ok: false, step: "remove", err: new Error("桩：删除失败") }
          : { ok: true, existed: false };
      }
      return eraseRepository.run(input);
    },
  };
  return stub;
}

/** 删除失败时平台写的那条错误日志（规格 P-43：带工程编号和请求号）。 */
export function eraseErrors(app: { log: { entries(): Record<string, unknown>[] } }) {
  return app.log
    .entries()
    .filter((entry) => entry.level === 50 && String(entry.msg).includes("仓库目录"));
}

/** 规格P-47 点名的六张表：删工程不该带走别的模块的任何东西。 */
export const SIX_TABLES = [
  "sessions",
  "session_entries",
  "receipts",
  "sandboxes",
  "deploy_releases",
  "deploy_release_logs",
] as const;
export type SixTable = (typeof SIX_TABLES)[number];

/** 六张表各自的行数。 */
export async function sixTableCounts(db: Db): Promise<Record<SixTable, number>> {
  const counts = {} as Record<SixTable, number>;
  for (const table of SIX_TABLES) {
    const rows = await db.execute(sql.raw(`select count(*)::int as n from ${table}`));
    counts[table] = (rows.rows as Array<{ n: number }>)[0]?.n ?? 0;
  }
  return counts;
}

/** 事件表的总行数（「事件数不变」的断言用）。 */
export async function eventCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from events`);
  return (rows.rows as Array<{ n: number }>)[0]?.n ?? 0;
}
