import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  feedbackEventCount,
  itemRow,
  like,
  likeRows,
  person,
  stageFeedback,
  submitItem,
  type FeedbackStage,
} from "./testing/feedback-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 点赞（规格 FB-12、FB-38）：表驱动四种组合各验赞数；重放结果不变；不发事件、不改更新时间、不进时间线；
 * 看不见的人点 404；名单不出接口；读表核对赞数等于点赞表的行数。真并发那一半要在真 Postgres 上验，记模块卡。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: FeedbackStage;
const db = (): DatabaseHandle["db"] => database.db;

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

describe("点赞设成真或假（FB-12、FB-38）", () => {
  it("表驱动四种组合：真×没赞过 +1、真×赞过不变、假×赞过 −1、假×没赞过不变；响应恰好两个键；事件数、更新时间、时间线都不动", async () => {
    const p = await person(stage, "fb12");
    const item = await submitItem(stage, p, "值得赞的");
    const before = await itemRow(db(), item.id);
    const eventsBefore = await feedbackEventCount(db());
    const steps: Array<[boolean, number]> = [
      [true, 1],
      [true, 1],
      [false, 0],
      [false, 0],
      [true, 1],
      [false, 0],
    ];
    for (const [liked, expected] of steps) {
      const r = await like(stage.app.app, p.cookie, item.id, liked);
      expect(r.status).toBe(200);
      expect(Object.keys(r.body as object).sort()).toEqual(["likeCount", "liked"]);
      expect(r.body, `liked=${String(liked)}`).toEqual({ likeCount: expected, liked });
      expect(JSON.stringify(r.body)).not.toContain(p.userId);
      expect((await itemRow(db(), item.id))?.like_count).toBe(expected);
      // 读表核对：意见行上的赞数等于点赞表的行数。
      expect(await likeRows(db(), item.id)).toHaveLength(expected);
    }
    expect(await feedbackEventCount(db())).toBe(eventsBefore);
    expect((await itemRow(db(), item.id))?.updated_at).toBe(before?.updated_at);
    expect((await itemRow(db(), item.id))?.status).toBe("pending");
    expect((await like(stage.app.app, p.cookie, item.id, false)).body).toEqual({
      likeCount: 0,
      liked: false,
    });
  }, 30_000);

  it("两个人各记各的；管理员看得见全部在役的工程，赞得了别人的；看不见的人点 404，什么都不落", async () => {
    const alice = await person(stage, "fb12-a");
    const bob = await person(stage, "fb12-b");
    const item = await submitItem(stage, alice, "别人的");
    const denied = await like(stage.app.app, bob.cookie, item.id, true);
    expect(denied.status).toBe(404);
    expect(await likeRows(db(), item.id)).toEqual([]);
    expect((await itemRow(db(), item.id))?.like_count).toBe(0);
    expect((await like(stage.app.app, stage.admin.cookie, item.id, true)).body).toEqual({
      likeCount: 1,
      liked: true,
    });
    expect((await like(stage.app.app, alice.cookie, item.id, true)).body).toEqual({
      likeCount: 2,
      liked: true,
    });
    expect((await likeRows(db(), item.id)).map((row) => row.user_id).sort()).toEqual(
      [alice.userId, stage.admin.user.id].sort(),
    );
    // 取消只抹自己的那一个。
    expect((await like(stage.app.app, stage.admin.cookie, item.id, false)).body).toEqual({
      likeCount: 1,
      liked: false,
    });
    expect(await likeRows(db(), item.id)).toEqual([{ item_id: item.id, user_id: alice.userId }]);
  }, 30_000);
});
