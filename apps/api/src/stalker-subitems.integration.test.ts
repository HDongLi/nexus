import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { call, clock, createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import { clearWave3Tables, mountWave3Face, seedWave3Actors } from "./testing/wave3-stage.ts";

/**
 * Stalker 父子并发嵌套事务树 HTTP 实弹（2026-12-12 T-0135，设计 §3.3）：
 * 派生子单（201 / 幂等 200）、viewer 404、协作者可派生、父单跳数不变挂 awaiting_child、
 * 子单经显式步进办结后父单同事务恢复并只发一次 stalker.subitem.settled。
 */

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

beforeEach(async () => {
  await clearWave3Tables(database);
});

describe("父子并发嵌套事务树（HTTP 实弹，T-0135）", () => {
  it("POST /items/{itemId}/subitems：201 开卷、200 幂等、父单 hopCount 不变挂 awaiting_child；viewer 404、协作者可派生；子单办结后父单同事务恢复", async () => {
    const root = await roots.fresh();
    const clk = clock(new Date("2026-12-12T09:00:00.000Z"));
    const mounted = await mountWave3Face(database.db, "all", root, { time: clk });
    const { app } = mounted.composed;
    try {
      const { aliceCookie, bobCookie, eveCookie, proj } = await seedWave3Actors(
        database.db,
        app,
        root,
        { prefix: "sub", slug: "sub-crm", grantEveViewer: true },
      );
      const parentRes = await call(app, "/api/v1/stalker/steps", {
        method: "POST",
        cookie: aliceCookie,
        body: {
          correlationKey: "custom:http-parent",
          title: "父单：导出接口改造",
          projectId: proj.id,
          toState: "directive",
          direction: "down",
          summary: "下达改造指令",
          idempotencyKey: "http-parent-1",
        },
      });
      expect(parentRes.status).toBe(201);
      const parent = (parentRes.body as { item: { id: string; hopCount: number } }).item;
      const subPath = `/api/v1/stalker/items/${parent.id}/subitems`;
      const subBody = {
        kind: "request",
        title: "子请示：接口字段是否允许改名",
        summary: "需工程管理员裁决",
        idempotencyKey: "http-sub-1",
      };

      const viewerTry = await call(app, subPath, {
        method: "POST",
        cookie: eveCookie,
        body: subBody,
      });
      expect(viewerTry.status).toBe(404);
      expect(viewerTry.error?.code).toBe("stalker_item_not_found");

      const created = await call(app, subPath, {
        method: "POST",
        cookie: bobCookie,
        body: subBody,
      });
      expect(created.status).toBe(201);
      const createdBody = created.body as {
        item: { id: string; correlationKey: string; parentItemId: string };
        parent: { hopCount: number; executionStage: string };
        deduplicated: boolean;
      };
      expect(createdBody.item.parentItemId).toBe(parent.id);
      expect(createdBody.parent).toMatchObject({
        hopCount: parent.hopCount,
        executionStage: "awaiting_child",
      });

      const replay = await call(app, subPath, { method: "POST", cookie: bobCookie, body: subBody });
      expect(replay.status).toBe(200);
      expect((replay.body as { item: { id: string } }).item.id).toBe(createdBody.item.id);

      const detail = await call(app, `/api/v1/stalker/items/${parent.id}`, { cookie: aliceCookie });
      expect(detail.status).toBe(200);
      expect(
        (detail.body as { subitems: Array<{ id: string }> }).subitems.map((i) => i.id),
      ).toEqual([createdBody.item.id]);

      const closeChild = await call(app, "/api/v1/stalker/steps", {
        method: "POST",
        cookie: aliceCookie,
        body: {
          correlationKey: createdBody.item.correlationKey,
          toState: "declare",
          direction: "down",
          resolution: "completed",
          summary: "准许改名",
          idempotencyKey: "http-sub-close",
        },
      });
      expect(closeChild.status).toBe(201);
      const after = await call(app, `/api/v1/stalker/items/${createdBody.item.id}`, {
        cookie: aliceCookie,
      });
      expect(
        (after.body as { parent: { executionStage: string; hopCount: number } | null }).parent,
      ).toMatchObject({ executionStage: "idle", hopCount: parent.hopCount });
      expect(
        (
          await database.db.execute(
            sql`select 1 from events where type = 'stalker.subitem.settled'`,
          )
        ).rows.length,
      ).toBe(1);
    } finally {
      await shutdownApp(mounted.composed, { close: async () => undefined });
    }
  });
});
