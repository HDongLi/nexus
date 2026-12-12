import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { createEventLog, type EventLog } from "@nexus/event-log";
import { ONTOLOGY_OBJECT_TYPES, ONTOLOGY_RELATIONS } from "@nexus/ontology";
import { createFakeClockTimers } from "@nexus/timers";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ONTOLOGY_CONSUMER_NAME,
  createOntologyModule,
  createOntologyRepo,
  ontologyErrorCodes,
  type OntologyModule,
} from "./index.ts";
import {
  FB_A,
  HOST_SHARED,
  INITIAL_EVENTS,
  MCP_G1,
  MCP_PROJ_A,
  POST_FEEDBACK_EVENTS,
  PROJ_A,
  PROJ_A_ADMIN,
  PROJ_B,
  PROJ_TEMP,
  REGULAR_USER,
  REL_A,
  SKILL_G1,
  SKILL_G2,
  SYS_ADMIN,
  type SeedEvent,
} from "./ontology-fixtures.ts";

/**
 * 客观语义本体 PGlite + EventLog 真实迁移集成测试（2026-12-12 T-0134，设计 §2.2 & 验收 1..4）。
 * 验证 10 类对象与 6 类 O2O 关系物化、解绑/删除平滑置 retired、游标重放幂等防快照膨胀与三级可见域隔离。
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../apps/api/drizzle/", import.meta.url));

describe("modules/ontology PGlite + EventLog 集成测试", () => {
  let dbHandle: DatabaseHandle;
  let eventLog: EventLog;
  let ontology: OntologyModule;
  const repo = createOntologyRepo();
  const fakeClock = createFakeClockTimers(new Date("2026-12-12T00:00:00.000Z"));

  const emitBatch = async (items: readonly SeedEvent[]) => {
    for (const [source, type, payload, subject] of items) {
      await eventLog.emit({ source, type, payload, ...(subject === undefined ? {} : { subject }) });
    }
  };

  beforeAll(async () => {
    dbHandle = await createDatabase();
    await runMigrations(dbHandle, MIGRATIONS_DIR);
    eventLog = createEventLog({ db: dbHandle.db });
    ontology = createOntologyModule({
      db: dbHandle.db,
      repo,
      eventLog,
      timers: fakeClock.timers,
      now: fakeClock.clock.now,
      listEditableProjectIds: async (caller) => (caller.id === PROJ_A_ADMIN.id ? [PROJ_A] : []),
    });
  });

  afterAll(async () => {
    await ontology.service.shutdown();
    await dbHandle.close();
  });

  it("全事件族物化全部 10 类客观实体与 6 类 O2O 关系谓词，删除/解绑平滑置 retired", async () => {
    await emitBatch(INITIAL_EVENTS);
    expect(
      (await ontology.service.getObject(SYS_ADMIN, "feedback", FB_A))?.object.lifecycleState,
    ).toBe("active");
    await emitBatch(POST_FEEDBACK_EVENTS);

    const summary = await ontology.service.getSummary(SYS_ADMIN);
    for (const objType of ONTOLOGY_OBJECT_TYPES) {
      expect(
        summary.byObjectType[objType].active + summary.byObjectType[objType].retired,
      ).toBeGreaterThanOrEqual(1);
    }
    for (const rel of ONTOLOGY_RELATIONS) {
      expect(summary.byRelation[rel]).toBeGreaterThanOrEqual(1);
    }
    expect(summary.totalObjects).toBe(summary.activeObjects + summary.retiredObjects);

    const projADetail = await ontology.service.getObject(SYS_ADMIN, "project", PROJ_A);
    expect(projADetail?.object.title).toBe("结算核心系统");
    const exposes = projADetail!.outgoingEdges.filter((e) => e.relation === "exposes_tool");
    expect(exposes.find((e) => e.toUri === `nx://mcp_server/${MCP_PROJ_A}`)?.lifecycleState).toBe(
      "active",
    );
    expect(exposes.find((e) => e.toUri === `nx://skill/${SKILL_G1}`)?.lifecycleState).toBe(
      "active",
    );
    expect(exposes.find((e) => e.toUri === `nx://skill/${SKILL_G2}`)?.lifecycleState).toBe(
      "retired",
    );
    expect(exposes.find((e) => e.toUri === `nx://mcp_server/${MCP_G1}`)?.lifecycleState).toBe(
      "retired",
    );
  });

  it("高频遥测心跳防快照膨胀且游标归零全量重放 100% 幂等", async () => {
    for (let i = 0; i < 4; i++) {
      await eventLog.emit({
        source: "literature",
        type: "literature.telemetry.ingested",
        payload: {
          entryId: i + 1,
          caseId: REL_A,
          caseKey: "telemetry:edge-01",
          correlationKey: "telemetry:edge-01",
          source: "kuma",
          externalId: null,
          kind: "heartbeat",
          severity: "info",
          projectId: PROJ_A,
          projectSlug: "billing-core",
          hostNode: "telemetry-edge-01",
          title: `心跳 #${String(i)}`,
          summary: "ok",
          causalHop: 0,
          redacted: false,
        },
      });
    }

    expect(
      (await ontology.service.getObject(SYS_ADMIN, "host", "telemetry-edge-01"))?.snapshots,
    ).toHaveLength(1);
    const beforeSummary = await ontology.service.getSummary(SYS_ADMIN);
    const beforeProjA = await ontology.service.getObject(SYS_ADMIN, "project", PROJ_A);

    await repo.upsertCursor(dbHandle.db, ONTOLOGY_CONSUMER_NAME, 0, fakeClock.clock.now());
    await ontology.service.syncNow();

    expect(await ontology.service.getSummary(SYS_ADMIN)).toEqual(beforeSummary);
    expect(await ontology.service.getObject(SYS_ADMIN, "project", PROJ_A)).toEqual(beforeProjA);
    expect(
      (await ontology.service.getObject(SYS_ADMIN, "host", "telemetry-edge-01"))?.snapshots,
    ).toHaveLength(1);
  });

  it("两级管理员可见域裁剪（一跳关联全局对象可见、跨工程对端隐藏、不可见详情回 404 ontology_object_not_found）", async () => {
    const projASummary = await ontology.service.getSummary(PROJ_A_ADMIN);
    expect(projASummary.byObjectType.project).toEqual({ active: 1, retired: 0 });
    expect(projASummary.totalObjects).toBeLessThan(
      (await ontology.service.getSummary(SYS_ADMIN)).totalObjects,
    );

    const sharedHostForA = await ontology.service.getObject(PROJ_A_ADMIN, "host", HOST_SHARED);
    expect(sharedHostForA).toBeDefined();
    expect(
      sharedHostForA!.incomingEdges.every(
        (e) => e.fromUri !== `nx://project/${PROJ_B}` && e.fromUri !== `nx://project/${PROJ_TEMP}`,
      ),
    ).toBe(true);

    expect(
      (await ontology.service.getObject(PROJ_A_ADMIN, "agent_role", "func:lead-01"))?.object
        .attributes,
    ).toMatchObject({ responseSlaSeconds: 1200 });
    expect(await ontology.service.getObject(PROJ_A_ADMIN, "project", PROJ_B)).toBeUndefined();
    expect(
      await ontology.service.getObject(PROJ_A_ADMIN, "ai_route", "local:text"),
    ).toBeUndefined();
    expect(
      await ontology.service.getObject(PROJ_A_ADMIN, "agent_role", "func:exec-00"),
    ).toBeUndefined();

    const regSummary = await ontology.service.getSummary(REGULAR_USER);
    expect(regSummary.totalObjects).toBe(0);
    expect((await ontology.service.listObjects(REGULAR_USER, {})).items).toEqual([]);

    let capturedStatus = 0;
    let capturedBody: unknown;
    await ontology.bindings[2]!.handler(
      {
        get: (key: string) =>
          key === "user"
            ? { id: REGULAR_USER.id, username: "viewer", isAdmin: false }
            : key === "requestId"
              ? "req-test-404"
              : undefined,
        req: { valid: () => ({ objectType: "project", objectId: PROJ_A }) },
        json: (body: unknown, status: number) => {
          capturedStatus = status;
          capturedBody = body;
          return new Response(JSON.stringify(body), { status });
        },
      } as never,
      (async () => undefined) as never,
    );
    expect(capturedStatus).toBe(404);
    expect(capturedBody).toMatchObject({
      error: { code: ontologyErrorCodes.objectNotFound, requestId: "req-test-404" },
    });

    const toolProviders = await ontology.service.listObjects(PROJ_A_ADMIN, {
      relation: "exposes_tool",
      q: "ledger-writer",
      limit: 10,
    });
    expect(toolProviders.items.map((i) => i.uri)).toEqual([`nx://mcp_server/${MCP_PROJ_A}`]);
    expect(
      (await ontology.service.listObjects(SYS_ADMIN, { q: "100%_not_matching" })).items,
    ).toEqual([]);

    await ontology.service.start();
    expect(fakeClock.timers.pendingCount()).toBe(1);
    fakeClock.clock.tick(2_500);
    await ontology.service.whenIdle();
    await ontology.service.shutdown();
    expect(fakeClock.timers.pendingCount()).toBe(0);
  });
});
