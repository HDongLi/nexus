import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FEEDBACK,
  countingFacts,
  person,
  stageFeedback,
  submitItem,
  type FeedbackStage,
  type Item,
} from "./testing/feedback-stage.ts";
import { call, createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 意见池清单与计数（规格 FB-31、FB-32）：三个筛选、计数数的是全池不随筛选变、读清单/计数/我的意见时不问队列。
 * 从 feedback-triage 拆开只因为铁律 8 的行数上限；这里的库是干净的，计数可以比绝对值。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: FeedbackStage;
let facts: ReturnType<typeof countingFacts>;
const db = (): DatabaseHandle["db"] => database.db;
const WINDOW = 60_000;

/** 直写表把一条意见置成某个状态（五种状态的清单用；不经队列）。 */
async function forceStatus(id: string, status: string): Promise<void> {
  await db().execute(sql`update feedback_items set status = ${status} where id = ${id}`);
}

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  facts = countingFacts();
  stage = await stageFeedback(database.db, await roots.fresh(), {
    feedback: { taskFactsOf: facts.taskFactsOf },
  });
  facts.attach(stage.app.queue.service);
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await roots.removeAll();
  await database.close();
});

describe("清单与计数（FB-31、FB-32）", () => {
  it("造十条跨两个工程、五种状态：按工程筛、按状态筛、按类型筛、三个同时给；计数不随筛选变；读清单、计数、我的意见时事实桩的调用数是 0", async () => {
    const a = await person(stage, "fb31-a");
    const b = await person(stage, "fb31-b");
    const plan: Array<[typeof a, string, string]> = [
      [a, "bug", "pending"],
      [a, "bug", "questioned"],
      [a, "idea", "queued"],
      [a, "question", "done"],
      [a, "idea", "rejected"],
      [b, "bug", "pending"],
      [b, "idea", "questioned"],
      [b, "question", "queued"],
      [b, "bug", "done"],
      [b, "idea", "rejected"],
    ];
    const made: Array<{ id: string; projectId: string; type: string; status: string }> = [];
    for (const [who, type, status] of plan) {
      stage.clock.tick(WINDOW);
      const it = await submitItem(stage, who, `${type}-${status}`, { type });
      await forceStatus(it.id, status);
      made.push({ id: it.id, projectId: who.projectId, type, status });
    }
    const list = async (
      query: Record<string, string>,
    ): Promise<{ items: Item[]; counts: { pending: number; questioned: number } }> => {
      const r = await call(stage.app.app, FEEDBACK.list(query), { cookie: stage.admin.cookie });
      if (r.status !== 200) throw new Error(`清单没有回 200：${String(r.status)}`);
      return r.body as { items: Item[]; counts: { pending: number; questioned: number } };
    };
    const callsBefore = facts.calls();
    const byProject = await list({ projectId: a.projectId });
    expect(byProject.items.map((i) => i.id).sort()).toEqual(
      made
        .filter((m) => m.projectId === a.projectId)
        .map((m) => m.id)
        .sort(),
    );
    expect(byProject.counts).toEqual({ pending: 2, questioned: 2 });
    const byStatus = await list({ status: "done" });
    expect(byStatus.items.map((i) => i.id).sort()).toEqual(
      made
        .filter((m) => m.status === "done")
        .map((m) => m.id)
        .sort(),
    );
    expect(byStatus.counts).toEqual({ pending: 2, questioned: 2 });
    const byType = await list({ type: "question" });
    expect(byType.items).toHaveLength(2);
    expect(byType.items.every((i) => i.type === "question")).toBe(true);
    const all = await list({ projectId: b.projectId, status: "queued", type: "question" });
    expect(all.items.map((i) => i.id)).toEqual([made[7]?.id]);
    const everything = await list({});
    expect(everything.items).toHaveLength(10);
    // 新的在前。
    expect(everything.items[0]?.id).toBe(made[9]?.id);
    expect(everything.counts).toEqual({ pending: 2, questioned: 2 });
    const counts = await call(stage.app.app, FEEDBACK.counts, { cookie: stage.admin.cookie });
    expect(counts.body).toEqual({ pending: 2, questioned: 2 });
    expect((await call(stage.app.app, FEEDBACK.mine, { cookie: a.cookie })).status).toBe(200);
    expect(facts.calls()).toBe(callsBefore);
    // 时间线全有：清单里的每一条都带 posts 数组（哪怕是空的）。
    for (const i of everything.items) expect(Array.isArray(i.posts)).toBe(true);
  }, 120_000);
});
