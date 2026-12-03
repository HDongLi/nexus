import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FEEDBACK,
  countingFacts,
  like,
  person,
  reply,
  stageFeedback,
  submitItem,
  triage,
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

  it("liked 是调用者自己赞没赞（审查 D-01）：管理员赞过甲的一条之后，清单里和四个动作的回应里它都是 liked 真赞数一；没赞的那条是假", async () => {
    const a = await person(stage, "fb31-liked");
    const liked = await submitItem(stage, a, "被赞的那条");
    stage.clock.tick(WINDOW);
    const plain = await submitItem(stage, a, "没被赞的那条");
    const set = await like(stage.app.app, stage.admin.cookie, liked.id, true);
    expect(set.status).toBe(200);
    expect(set.body).toEqual({ likeCount: 1, liked: true });
    const find = async (id: string): Promise<Item | undefined> => {
      const r = await call(stage.app.app, FEEDBACK.list({ projectId: a.projectId }), {
        cookie: stage.admin.cookie,
      });
      return (r.body as { items: Item[] }).items.find((i) => i.id === id);
    };
    expect(await find(liked.id)).toMatchObject({ likeCount: 1, liked: true });
    expect(await find(plain.id)).toMatchObject({ likeCount: 0, liked: false });
    // 四个动作的回应（都是分拣侧的 Feedback）。
    const noted = await triage(stage.app.app, stage.admin.cookie, liked.id, "note", {
      text: "看一下",
    });
    expect(noted.body).toMatchObject({ item: { likeCount: 1, liked: true } });
    const asked = await triage(stage.app.app, stage.admin.cookie, liked.id, "question", {
      text: "哪个页面？",
    });
    expect(asked.body).toMatchObject({ item: { likeCount: 1, liked: true } });
    stage.clock.tick(WINDOW);
    expect((await reply(stage.app.app, a.cookie, liked.id, "登录那个")).status).toBe(201);
    const accepted = await triage(stage.app.app, stage.admin.cookie, liked.id, "accept");
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ item: { likeCount: 1, liked: true } });
    const rejected = await triage(stage.app.app, stage.admin.cookie, plain.id, "reject", {
      text: "重复了",
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({ item: { likeCount: 0, liked: false } });
  }, 60_000);
});
