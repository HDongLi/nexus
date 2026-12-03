import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  feedbackEvents,
  itemRow,
  person,
  postRows,
  reply,
  repoWhoseFirstLockLoses,
  stageFeedback,
  submit,
  submitItem,
  triage,
  type FeedbackStage,
  type Item,
} from "./testing/feedback-stage.ts";
import { createTestDatabase, dumpWarnings, type Reply } from "./testing/kit.ts";
import { taskCount } from "./testing/queue-stage.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 文字和留言的几条规矩（2026-12-03 T-0093 审查的 D-02、D-03 和 D-06 的 M22 各补一条够得着的用例）：
 * 六个文字字段带空字符回 400、不占窗口；被 409 拒的留言不占窗口；留言输了一次状态竞争，重来的那一轮不被自己刚记的窗口挡。
 * 限频靠注入的时钟拨表；这里入的队不派发。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: FeedbackStage;
const db = (): DatabaseHandle["db"] => database.db;
const WINDOW = 60_000;
const item = (r: { body: unknown }): Item => (r.body as { item: Item }).item;

/** 直写表把一条意见置成已进队列、指着一条任务（不经队列）。 */
async function forceQueued(id: string): Promise<string> {
  const taskId = randomUUID();
  await db().execute(
    sql`update feedback_items set status = 'queued', task_id = ${taskId} where id = ${id}`,
  );
  return taskId;
}

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  stage = await stageFeedback(database.db, await roots.fresh());
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await roots.removeAll();
  await database.close();
});

describe("带空字符的正文回 400（FB-02、FB-09；审查 D-03）", () => {
  it("六个文字字段带 U+0000 各回 400 invalid_request（details.field 是 text），什么都不写、不进 500 的日志；同一时刻一条合法的提交照常 201（不占窗口）", async () => {
    const p = await person(stage, "fb02-nul");
    const created = await submitItem(stage, p, "带空字符之前的那条");
    // 拨过窗口：接着被拒的那几次要是占了窗口，下面那条合法的提交就会 429。
    stage.clock.tick(WINDOW);
    const admin = stage.admin.cookie;
    const bad = "a\u0000b";
    const hits: Array<[string, () => Promise<Reply>]> = [
      [
        "提交正文",
        () => submit(stage.app.app, p.cookie, { projectId: p.projectId, type: "bug", text: bad }),
      ],
      ["留言", () => reply(stage.app.app, p.cookie, created.id, bad)],
      ["接受的任务文本", () => triage(stage.app.app, admin, created.id, "accept", { text: bad })],
      ["驳回理由", () => triage(stage.app.app, admin, created.id, "reject", { text: bad })],
      ["追问", () => triage(stage.app.app, admin, created.id, "question", { text: bad })],
      ["内部备注", () => triage(stage.app.app, admin, created.id, "note", { text: bad })],
    ];
    const tasksBefore = await taskCount(db());
    const errorsBefore = errorLines();
    for (const [label, hit] of hits) {
      const r = await hit();
      expect(r.status, label).toBe(400);
      expect(r.error?.code, label).toBe("invalid_request");
      expect(r.error?.details?.field, label).toBe("text");
    }
    expect(await itemRow(db(), created.id)).toMatchObject({ status: "pending", task_id: null });
    expect(await postRows(db(), created.id)).toEqual([]);
    expect(await taskCount(db())).toBe(tasksBefore);
    // 没有一条走到应用的错误处理（原先空字符到写库才炸，500 加一行 50 的日志——那行还带出参数，见 D-04）。
    expect(errorLines().length).toBe(errorsBefore.length);
    // 被拒的那次提交不占窗口：同一时刻一条合法的照常 201。
    const good = await submit(stage.app.app, p.cookie, {
      projectId: p.projectId,
      type: "bug",
      text: "去掉空字符的",
    });
    expect(good.status).toBe(201);
  }, 60_000);
});

describe("留言的限频排在状态闸之后，一次请求只查一次（FB-09、FB-13；审查 D-02、D-06 的 M22）", () => {
  it("被 409 拒的留言不占窗口：对已进队列的那条留言 409 之后，同一时刻对另一条 201，再下一条才 429", async () => {
    const p = await person(stage, "fb13-409");
    const queued = await submitItem(stage, p, "排队中的");
    stage.clock.tick(WINDOW);
    const pending = await submitItem(stage, p, "待分拣的");
    stage.clock.tick(WINDOW);
    const later = await submitItem(stage, p, "再一条待分拣的");
    await forceQueued(queued.id);
    // 提交和留言共用一个窗口：拨过去，此刻这个账号名下没有占着的窗口。
    stage.clock.tick(WINDOW);
    const denied = await reply(stage.app.app, p.cookie, queued.id, "想插一句");
    expect(denied.status).toBe(409);
    expect(denied.error?.code).toBe("feedback_item_queued");
    const allowed = await reply(stage.app.app, p.cookie, pending.id, "这一句");
    expect(allowed.status, dumpWarnings(stage.app)).toBe(201);
    const limited = await reply(stage.app.app, p.cookie, later.id, "紧接着的一句");
    expect(limited.status).toBe(429);
    expect(limited.error?.code).toBe("feedback_rate_limited");
    expect(await postRows(db(), queued.id)).toEqual([]);
  }, 30_000);

  it("留言输了一次状态竞争（核对现状那一句之前意见被追问了）：重读后重开成功 201，不被自己刚记的窗口挡成 429；事件一条 reopened 真", async () => {
    const p = await person(stage, "fb13-race");
    const created = await submitItem(stage, p, "会被抢的那条");
    const app = await stage.reboot({ feedback: { repo: repoWhoseFirstLockLoses("questioned") } });
    try {
      stage.clock.tick(WINDOW);
      const r = await reply(app.app, p.cookie, created.id, "登录那个");
      expect(r.status, dumpWarnings(app)).toBe(201);
      expect(item(r).status).toBe("pending");
      expect(item(r).posts.map((post) => post.kind)).toEqual(["user"]);
      expect(await itemRow(db(), created.id)).toMatchObject({ status: "pending", task_id: null });
      expect(await feedbackEvents(db(), "feedback.item.replied", created.id)).toEqual([
        expect.objectContaining({
          payload: {
            itemId: created.id,
            projectId: p.projectId,
            reopened: true,
            actorId: p.userId,
          },
        }),
      ]);
    } finally {
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 30_000);
});

/** 应用日志里 50（错误）的那几行。 */
function errorLines(): Record<string, unknown>[] {
  return stage.app.log.entries().filter((entry) => entry.level === 50);
}
