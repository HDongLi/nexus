import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GW, callAdmin, stageAiGateway, type AiGatewayStage } from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 用量按应用×日期聚合查询与明细游标分页集成验收（GW-49、GW-50，2026-12-06）。
 */

let database: DatabaseHandle;
let stage: AiGatewayStage;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageAiGateway(database.db, {
    startAt: new Date("2026-12-06T12:00:00.000Z"),
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
});

async function seedUsage(row: {
  occurredAt: string;
  usageDay: string;
  appSlug: string;
  capability: string;
  stream: boolean;
  status: number;
  promptTokens: number;
  completionTokens: number;
  usageSource: "upstream_body" | "upstream_stream" | "unavailable";
  requestId: string;
}): Promise<void> {
  const total = row.promptTokens + row.completionTokens;
  await stage.db.execute(
    sql`insert into ai_gateway_usage_records
      (occurred_at, usage_day, app_slug, path, capability, model, provider_slug, stream, status, latency_ms, prompt_tokens, completion_tokens, total_tokens, usage_source, note, request_id)
      values (
        ${new Date(row.occurredAt)}, ${row.usageDay}, ${row.appSlug}, '/chat/completions',
        ${row.capability}, 'fake-m', 'main', ${row.stream}, ${row.status}, 50,
        ${row.promptTokens}, ${row.completionTokens}, ${total}, ${row.usageSource}, '', ${row.requestId}
      )`,
  );
}

describe("用量聚合与游标分页（GW-49、GW-50）", () => {
  it("空库查 GET /usage 回 200 全 0；跨多日多应用精准聚合含 uncountedStreamCalls；非法范围回 400", async () => {
    const empty = await callAdmin(stage, `${GW.usage}?days=7`);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({
      since: "2026-11-30",
      until: "2026-12-06",
      days: 7,
      summary: {
        totalCalls: 0,
        errorCalls: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        uncountedStreamCalls: 0,
      },
      byAppDay: [],
    });

    // 参数越界与非法日期全部回 400
    for (const qs of [
      "?days=91",
      "?days=0",
      "?from=2026-12-06&to=2026-12-01",
      "?from=2026-09-01&to=2026-12-06",
      "?from=2026-02-30&to=2026-03-01",
      "?from=2026-12-01",
      "?days=7&from=2026-12-01&to=2026-12-06",
    ]) {
      expect((await callAdmin(stage, `${GW.usage}${qs}`)).status, qs).toBe(400);
    }

    // 写入跨多日、多应用、非流式 + 流式有值 + 流式 unavailable + 错误记录
    await seedUsage({
      occurredAt: "2026-12-05T10:00:00.000Z",
      usageDay: "2026-12-05",
      appSlug: "beta-app",
      capability: "text",
      stream: false,
      status: 200,
      promptTokens: 100,
      completionTokens: 50,
      usageSource: "upstream_body",
      requestId: "r-1",
    });
    await seedUsage({
      occurredAt: "2026-12-06T08:00:00.000Z",
      usageDay: "2026-12-06",
      appSlug: "alpha-app",
      capability: "text",
      stream: true,
      status: 200,
      promptTokens: 20,
      completionTokens: 30,
      usageSource: "upstream_stream",
      requestId: "r-2",
    });
    await seedUsage({
      occurredAt: "2026-12-06T09:00:00.000Z",
      usageDay: "2026-12-06",
      appSlug: "alpha-app",
      capability: "vision",
      stream: true,
      status: 200,
      promptTokens: 0,
      completionTokens: 0,
      usageSource: "unavailable",
      requestId: "r-3",
    });
    await seedUsage({
      occurredAt: "2026-12-06T10:00:00.000Z",
      usageDay: "2026-12-06",
      appSlug: "alpha-app",
      capability: "text",
      stream: false,
      status: 502,
      promptTokens: 0,
      completionTokens: 0,
      usageSource: "unavailable",
      requestId: "r-4",
    });

    const agg = await callAdmin(stage, `${GW.usage}?from=2026-12-05&to=2026-12-06`);
    expect(agg.status).toBe(200);
    expect(agg.body).toEqual({
      since: "2026-12-05",
      until: "2026-12-06",
      days: 2,
      summary: {
        totalCalls: 4,
        errorCalls: 1,
        promptTokens: 120,
        completionTokens: 80,
        totalTokens: 200,
        uncountedStreamCalls: 1,
      },
      byAppDay: [
        {
          appSlug: "alpha-app",
          day: "2026-12-06",
          calls: 3,
          errorCalls: 1,
          promptTokens: 20,
          completionTokens: 30,
          totalTokens: 50,
        },
        {
          appSlug: "beta-app",
          day: "2026-12-05",
          calls: 1,
          errorCalls: 0,
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
        },
      ],
    });

    // 按 capability 过滤
    const onlyVision = await callAdmin(stage, `${GW.usage}?days=7&capability=vision`);
    expect(onlyVision.body).toMatchObject({
      summary: { totalCalls: 1, uncountedStreamCalls: 1, totalTokens: 0 },
    });
  });

  it("插 60 条记录游标分页无漏无重，并支持 appSlug / capability / outcome 过滤（GW-50）", async () => {
    await stage.db.execute(sql`delete from ai_gateway_usage_records`);
    for (let i = 1; i <= 60; i += 1) {
      await seedUsage({
        occurredAt: `2026-12-06T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        usageDay: "2026-12-06",
        appSlug: i % 2 === 0 ? "even-app" : "odd-app",
        capability: i % 3 === 0 ? "vision" : "text",
        stream: false,
        status: i % 5 === 0 ? 500 : 200,
        promptTokens: 1,
        completionTokens: 1,
        usageSource: "upstream_body",
        requestId: `page-req-${String(i)}`,
      });
    }

    const collected: number[] = [];
    let beforeId: number | null = null;
    let pages = 0;
    while (true) {
      pages += 1;
      const qs = beforeId === null ? "?limit=25" : `?limit=25&beforeId=${String(beforeId)}`;
      const res = await callAdmin(stage, `${GW.usageRecords}${qs}`);
      expect(res.status).toBe(200);
      const body = res.body as {
        records: Array<{ id: number }>;
        nextBeforeId: number | null;
        hasMore: boolean;
      };
      for (const rec of body.records) collected.push(rec.id);
      if (!body.hasMore) {
        expect(body.nextBeforeId).toBeNull();
        break;
      }
      expect(body.nextBeforeId).toBe(body.records.at(-1)?.id);
      beforeId = body.nextBeforeId;
    }

    expect(pages).toBe(3);
    expect(collected).toHaveLength(60);
    // 严格降序、无漏无重
    expect(new Set(collected).size).toBe(60);
    for (let i = 1; i < collected.length; i += 1) {
      expect(collected[i]!).toBeLessThan(collected[i - 1]!);
    }

    // outcome=error 过滤（60/5 = 12 条 500）
    const errs = await callAdmin(stage, `${GW.usageRecords}?limit=50&outcome=error`);
    expect((errs.body as { records: unknown[] }).records).toHaveLength(12);
    // appSlug + capability 过滤（偶且3的倍数 -> 6的倍数 = 10 条）
    const filtered = await callAdmin(
      stage,
      `${GW.usageRecords}?limit=50&appSlug=even-app&capability=vision`,
    );
    expect((filtered.body as { records: unknown[] }).records).toHaveLength(10);
  });
});
