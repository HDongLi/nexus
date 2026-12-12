import { createDatabase } from "@nexus/db";
import { sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 0041_literature_phase_and_domains.sql 存量数据无损回填集成测试（2026-12-12 T-0136，设计 §4.1）：
 * 先重放 0000..0038 迁移并灌入旧版有域/未归域案卷与 7 类锚点对象，再执行 0041 迁移，
 * 核验 origin_intent、business_domains、object_uri 与 10 类对象 CHECK 平滑生效。
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../drizzle", import.meta.url));

describe("0041_literature_phase_and_domains.sql 存量数据回填", () => {
  it("在已有 0038 存量行的库上平滑回填 origin_intent、business_domains 与 object_uri 并放宽 10 类对象约束", async () => {
    const legacyDb = await createDatabase({});
    try {
      const journal = JSON.parse(
        readFileSync(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
      ) as { entries: Array<{ tag: string }> };

      for (const entry of journal.entries) {
        if (entry.tag === "0041_literature_phase_and_domains") break;
        const rawSql = readFileSync(join(MIGRATIONS_DIR, `${entry.tag}.sql`), "utf8");
        for (const stmt of rawSql.split("--> statement-breakpoint")) {
          if (stmt.trim() !== "") await legacyDb.db.execute(sql.raw(stmt));
        }
      }

      const c1 = "80000000-0000-4000-8000-000000000001";
      const c2 = "80000000-0000-4000-8000-000000000002";
      await legacyDb.db.execute(sql`
        insert into literature_cases (id, case_key, title, primary_source, latest_kind, severity, entry_count, business_domain, intent_genre, opened_at, last_activity_at)
        values
          (${c1}::uuid, 'legacy:1', '存量应急卷', 'deploy', 'deploy.release.failed', 'critical', 1, '销售与合同', 'incident', now(), now()),
          (${c2}::uuid, 'legacy:2', '存量未归域创设卷', 'stalker', 'stalker.item.stepped', 'info', 1, '', 'creation', now(), now())
      `);
      await legacyDb.db.execute(sql`
        insert into literature_case_objects (case_id, object_type, object_id, label, created_at)
        values (${c1}::uuid, 'external', 'CTR-LEGACY-01', '存量合同', now())
      `);

      const mig0041 = readFileSync(
        join(MIGRATIONS_DIR, "0041_literature_phase_and_domains.sql"),
        "utf8",
      );
      for (const stmt of mig0041.split("--> statement-breakpoint")) {
        if (stmt.trim() !== "") await legacyDb.db.execute(sql.raw(stmt));
      }

      const casesRes = await legacyDb.db.execute<{
        id: string;
        origin_intent: string;
        business_domains: string[];
      }>(sql`select id, origin_intent, business_domains from literature_cases order by case_key`);
      expect(casesRes.rows).toEqual([
        { id: c1, origin_intent: "incident", business_domains: ["销售与合同"] },
        { id: c2, origin_intent: "creation", business_domains: [] },
      ]);

      const objRes = await legacyDb.db.execute<{ object_uri: string }>(
        sql`select object_uri from literature_case_objects where case_id = ${c1}::uuid`,
      );
      expect(objRes.rows).toEqual([{ object_uri: "nx://external/CTR-LEGACY-01" }]);

      await legacyDb.db.execute(sql`
        insert into literature_case_objects (case_id, object_type, object_id, object_uri, label, created_at)
        values
          (${c1}::uuid, 'mcp_server', 'srv-01', 'nx://mcp_server/srv-01', 'MCP', now()),
          (${c1}::uuid, 'skill', 'sk-01', 'nx://skill/sk-01', 'Skill', now()),
          (${c1}::uuid, 'agent_role', 'func:lead', 'nx://agent_role/func:lead', '岗位', now())
      `);
    } finally {
      await legacyDb.close();
    }
  });
});
