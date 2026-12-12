import type { DatabaseHandle, Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { FaceMode } from "@nexus/identity";
import type { Inspection } from "@nexus/sessions";
import { ruleInspection } from "@nexus/sessions";
import { computeSandboxTaskTag } from "@nexus/stalker-module";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { composeApp, type Composed } from "../compose.ts";
import { shutdownApp } from "../shutdown.ts";
import { call, clock, loginAs, memoryLog, seedUser, type Clock } from "./kit.ts";
import { cannedGit, seedProject } from "./projects.ts";
import { queueTimers } from "./queue-stage.ts";

/**
 * Wave 3（T-0120）在途追溯与文献馆集成测试共享夹具（守住每个测试文件 <= 400 行，铁律 8）。
 */

export const WAVE3_PASSWORD = "wave3-test-password-1";

export const wave3InspectWithBlock: Inspection = (text, dir, pid) =>
  text.includes("STRICT_BLOCK_PAYLOAD")
    ? { text, hits: [{ type: "blocked-secret", count: 1 }], verdict: "blocked" }
    : ruleInspection(text, dir, pid);

export async function mountWave3Face(
  db: Db,
  faceMode: FaceMode,
  root: string,
  options?: { time?: Clock; maxBodyBytes?: number },
) {
  const clk = options?.time ?? clock(new Date("2026-12-10T10:00:00.000Z"));
  const timers = queueTimers(clk);
  const composed: Composed = await composeApp({
    db,
    log: memoryLog().log,
    version: "9.9.9",
    runtime: "vtest",
    passwordMinLength: 8,
    projectsRoot: join(root, "projects"),
    dataDir: join(root, "data"),
    projectDocsRoot: join(root, "project-docs"),
    projects: { git: cannedGit() },
    sessions: { inspect: wave3InspectWithBlock },
    queue: { timers },
    servers: { timers },
    deploy: { timers },
    inspection: { timers },
    projectDocs: { timers },
    previewRelay: { timers },
    stalker: { timers },
    literature: {
      timers,
      ...(options?.maxBodyBytes === undefined
        ? {}
        : { tuning: { maxBodyBytes: options.maxBodyBytes } }),
    },
    cybernetics: { timers },
    ontology: { timers },
    now: clk.now,
    faceMode,
  });
  return { composed, clk, timers };
}

export async function withThreeWave3Faces(
  db: Db,
  root: string,
  adminUsername: string,
  fn: (ctx: {
    allM: Awaited<ReturnType<typeof mountWave3Face>>;
    devM: Awaited<ReturnType<typeof mountWave3Face>>;
    prodM: Awaited<ReturnType<typeof mountWave3Face>>;
    cookie: string;
  }) => Promise<void>,
): Promise<void> {
  const allM = await mountWave3Face(db, "all", root);
  const devM = await mountWave3Face(db, "dev", root);
  const prodM = await mountWave3Face(db, "prod", root);
  try {
    await seedUser(db, { username: adminUsername, password: WAVE3_PASSWORD, isAdmin: true });
    const cookie = (await loginAs(allM.composed.app, adminUsername, WAVE3_PASSWORD)).cookie;
    await fn({ allM, devM, prodM, cookie });
  } finally {
    await shutdownApp(allM.composed, { close: async () => undefined });
    await shutdownApp(devM.composed, { close: async () => undefined });
    await shutdownApp(prodM.composed, { close: async () => undefined });
  }
}

export async function clearWave3Tables(database: DatabaseHandle): Promise<void> {
  await database.db.execute(sql`delete from ontology_object_snapshots`);
  await database.db.execute(sql`delete from ontology_edges`);
  await database.db.execute(sql`delete from ontology_objects`);
  await database.db.execute(sql`delete from ontology_cursors`);
  await database.db.execute(sql`delete from cybernetics_evaluations`);
  await database.db.execute(sql`delete from cybernetics_approvals`);
  await database.db.execute(sql`delete from cybernetics_cooldowns`);
  await database.db.execute(sql`delete from cybernetics_cursors`);
  await database.db.execute(sql`delete from cybernetics_rule_versions`);
  await database.db.execute(sql`delete from cybernetics_rules`);
  await database.db.execute(sql`delete from face_bridge_gateway_snapshots`);
  await database.db.execute(sql`delete from stalker_steps`);
  await database.db.execute(sql`delete from stalker_items`);
  await database.db.execute(sql`delete from stalker_cursors`);
  await database.db.execute(sql`delete from literature_case_objects`);
  await database.db.execute(sql`delete from literature_case_feedbacks`);
  await database.db.execute(sql`delete from literature_entries`);
  await database.db.execute(sql`delete from literature_cases`);
  await database.db.execute(sql`delete from literature_source_tokens`);
  await database.db.execute(sql`delete from literature_cursors`);
  await database.db.execute(sql`delete from portal_app_entries`);
  await database.db.execute(sql`delete from feedback_likes`);
  await database.db.execute(sql`delete from feedback_posts`);
  await database.db.execute(sql`delete from feedback_items`);
  await database.db.execute(sql`delete from queue_tasks`);
  await database.db.execute(sql`delete from project_members`);
  await database.db.execute(sql`delete from project_groups`);
  await database.db.execute(sql`delete from projects`);
  await database.db.execute(sql`delete from identity_sessions`);
  await database.db.execute(sql`delete from identity_users`);
  await database.db.execute(sql`delete from events`);
}

export async function seedWave3Actors(
  db: Db,
  app: Composed["app"],
  root: string,
  options: { prefix: string; slug: string; grantEveViewer?: boolean },
) {
  const chief = await seedUser(db, {
    username: `${options.prefix}-chief`,
    password: WAVE3_PASSWORD,
    isAdmin: true,
  });
  const alice = await seedUser(db, {
    username: `${options.prefix}-alice`,
    password: WAVE3_PASSWORD,
  });
  const bob = await seedUser(db, { username: `${options.prefix}-bob`, password: WAVE3_PASSWORD });
  const eve = await seedUser(db, { username: `${options.prefix}-eve`, password: WAVE3_PASSWORD });

  const chiefCookie = (await loginAs(app, `${options.prefix}-chief`, WAVE3_PASSWORD)).cookie;
  const aliceCookie = (await loginAs(app, `${options.prefix}-alice`, WAVE3_PASSWORD)).cookie;
  const bobCookie = (await loginAs(app, `${options.prefix}-bob`, WAVE3_PASSWORD)).cookie;
  const eveCookie = (await loginAs(app, `${options.prefix}-eve`, WAVE3_PASSWORD)).cookie;

  const proj = await seedProject(db, { slug: options.slug, createdById: chief.id }, root);
  await call(app, `/api/v1/projects/${proj.id}/admins`, {
    method: "PUT",
    cookie: chiefCookie,
    body: { userIds: [alice.id] },
  });
  await call(app, `/api/v1/projects/${proj.id}/collaborators`, {
    method: "PUT",
    cookie: aliceCookie,
    body: { userIds: [bob.id] },
  });
  if (options.grantEveViewer === true) {
    await call(app, `/api/v1/projects/${proj.id}/access`, {
      method: "PUT",
      cookie: aliceCookie,
      body: { groupIds: [], userIds: [eve.id] },
    });
  }
  return { chief, alice, bob, eve, chiefCookie, aliceCookie, bobCookie, eveCookie, proj };
}

export async function emitQueuedSandboxBlocked(
  eventLog: EventLog,
  projectId: string,
  occurredAt: string,
) {
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const sandboxId = randomUUID();
  const tag = computeSandboxTaskTag(taskId, 1);
  await eventLog.emit({
    type: "queue.task.enqueued",
    source: "queue",
    subject: taskId,
    payload: { taskId, projectId, priority: "high", attempt: 1, source: "api", dedupeKey: "" },
    occurredAt,
  });
  await eventLog.emit({
    type: "sessions.session.created",
    source: "sessions",
    subject: sessionId,
    payload: { sessionId, projectId, kind: "sandbox", name: tag },
    occurredAt,
  });
  await eventLog.emit({
    type: "sessions.sandbox.created",
    source: "sessions",
    subject: sandboxId,
    payload: {
      sandboxId,
      projectId,
      task: tag,
      branch: `sb/${tag}`,
      baseCommit: "b".repeat(40),
    },
    occurredAt,
  });
  await eventLog.emit({
    type: "sessions.session.started",
    source: "sessions",
    subject: sessionId,
    payload: { sessionId, projectId, kind: "sandbox", cause: "queue" },
    occurredAt,
  });
  await eventLog.emit({
    type: "sessions.receipt.recorded",
    source: "sessions",
    subject: sessionId,
    payload: {
      receiptSeq: 1,
      sessionId,
      projectId,
      sandboxId,
      audience: "user",
      status: "blocked",
      asksCount: 2,
      emitsCount: 0,
    },
    occurredAt,
  });
  return { taskId, sessionId, sandboxId, tag };
}
