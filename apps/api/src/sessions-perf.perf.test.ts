import type { DatabaseHandle } from "@nexus/db";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import { SESSIONS, projectFor, sessionOf, stageSessions } from "./testing/sessions.ts";

/**
 * 实测（任务书 §10.3：写接口预算 p95 ≤ 200 毫秒）：稳态发消息（会话已在跑、走立即投递那条路）
 * 从发请求到收到 201 的时间。不设硬断言（预算算实测账，不算测试闸）；数字抄进模块卡。
 * 住在量测套件，由 pnpm gate:perf 单独跑，不进合并闸（2026-11-29 T-0039）。
 */

const execFileAsync = promisify(execFile);

const cpuLoad = async (): Promise<string> => {
  if (process.platform !== "win32") return "非 Windows，没量";
  try {
    const { stdout } = await execFileAsync("powershell", [
      "-NoProfile",
      "-Command",
      "(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average",
    ]);
    return `CPU ${stdout.trim()}%`;
  } catch {
    return "CPU 没量出来";
  }
};

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

describe("实测：稳态发消息", () => {
  it("会话在跑时连发 30 条，量 201 的耗时（不在跑要拉起的那条路是冷态，不在这里量）", async () => {
    const root = await roots.fresh();
    const app = await stageSessions(database.db, root, {});
    try {
      const { cookie, projectId } = await projectFor(database.db, app, "alice");
      const created = await app.app.request(SESSIONS.sessionsOf(projectId), {
        method: "POST",
        headers: { cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
        body: JSON.stringify({ kind: "main" }),
      });
      const sessionId = sessionOf({
        status: created.status,
        body: await created.json(),
      } as never);
      await app.app.request(SESSIONS.start(projectId, sessionId), {
        method: "POST",
        headers: { cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      const deadline = performance.now() + 15_000;
      for (;;) {
        const rows = await database.db.execute(
          (await import("drizzle-orm")).sql`select status from sessions where id = ${sessionId}`,
        );
        if (((rows.rows as Array<{ status: string }>)[0]?.status ?? "") === "running") break;
        if (performance.now() > deadline) throw new Error("代理没有报就绪");
        await new Promise((resolve) => setTimeout(resolve, 80));
      }

      // 会话已由 start 拉起在跑：每一发都走「立即投递」的稳态路。3 条暖机、30 条计量。
      const send = async (text: string): Promise<number> => {
        const at = performance.now();
        const res = await app.app.request(SESSIONS.messages(projectId, sessionId), {
          method: "POST",
          headers: { cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        expect(res.status).toBe(201);
        return performance.now() - at;
      };
      const load = await cpuLoad();
      for (let i = 0; i < 3; i++) await send(`暖机 ${String(i)}`);
      const times: number[] = [];
      for (let i = 0; i < 30; i++) times.push(await send(`第 ${String(i)} 轮实测`));
      times.sort((a, b) => a - b);
      const pick = (fraction: number): number => {
        const index = Math.min(times.length - 1, Math.ceil(fraction * times.length) - 1);
        return Math.round(times[index] ?? 0);
      };
      const median = pick(0.5);
      const p95 = pick(0.95);
      process.stdout.write(
        `PERF ${load}｜稳态 30 条：min ${Math.round(times[0] ?? 0)} / 中位 ${median} / p95 ${p95} / max ${Math.round(times[times.length - 1] ?? 0)}ms\n`,
      );
      process.stdout.write(`PERF RAW ${times.map((value) => Math.round(value)).join(", ")}\n`);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});
