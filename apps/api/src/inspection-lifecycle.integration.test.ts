import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Composed } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import {
  KNOWN_CREDENTIAL,
  SUSPICIOUS_TEXT,
  chatOf,
  enableModel,
  entries,
  eventsOf,
  sendMessage,
  stageInspection,
  type InspectionStage,
} from "./testing/inspection-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 平台关停时的安检模块（规格 IN-27、IN-35；设计 12「平台关停」，2026-12-03 T-0095）：组合根的 shutdownApp 把它排在
 * 发布模块之后、服务器模块之前；在途的问一次中止什么都不记、排着的丢掉、探活的定时器清了，关停后定时器队列是空的；
 * 之后 review 一来就回、探活不再约。这个现场单开一个库（别的现场还在用它们自己的）。
 */

let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
});

/** 把五个模块的关停各包一层：先记下名字，再照原样关——断言次序用。 */
function recorded(stage: InspectionStage, order: string[]): Composed {
  const wrap = <Service extends { shutdown(): Promise<void> }>(
    name: string,
    service: Service,
  ): Service => ({
    ...service,
    shutdown: async () => {
      order.push(name);
      await service.shutdown();
    },
  });
  const app = stage.app;
  return {
    ...app,
    deploy: { ...app.deploy, service: wrap("deploy", app.deploy.service) },
    inspection: { ...app.inspection, service: wrap("inspection", app.inspection.service) },
    servers: { ...app.servers, service: wrap("servers", app.servers.service) },
    queue: { ...app.queue, service: wrap("queue", app.queue.service) },
    sessions: { ...app.sessions, service: wrap("sessions", app.sessions.service) },
  };
}

describe("平台关停时的安检模块", () => {
  it("调 shutdownApp：按次序收（发布、安检、服务器、队列、会话，最后才是库）；在途的问一次收干净什么都不记；定时器队列空；之后不再探不再问", async () => {
    const own: DatabaseHandle = await createTestDatabase();
    const stage = await stageInspection(own.db, await roots.fresh(), {
      fake: { behavior: "hang", credential: KNOWN_CREDENTIAL },
    });
    let closed = false;
    // 库这一步只记次序、不真关：关停之后还要直读事件表和轨迹（下面几条断言），读完在 finally 里真关。
    const recordedClose = async (): Promise<void> => {
      order.push("database");
    };
    let order: string[] = [];
    try {
      await enableModel(stage);
      await stage.app.inspection.service.whenIdle();
      const chat = await chatOf(stage, "lifecycle-member");
      const eventsBefore = (await eventsOf(own.db, "inspection")).length;
      expect((await sendMessage(stage, chat, SUSPICIOUS_TEXT)).status).toBe(201);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stage.app.inspection.service.state()).toMatchObject({ inFlight: 1 });
      const probes = stage.fake.probeCalls();
      expect(stage.timers.pendingCount()).toBeGreaterThan(0);

      await shutdownApp(recorded(stage, order), { close: recordedClose });
      expect(order).toEqual(["deploy", "inspection", "servers", "queue", "sessions", "database"]);
      expect(stage.app.inspection.service.state()).toMatchObject({
        stopping: true,
        probing: false,
        scheduled: false,
        inFlight: 0,
        queued: 0,
        pendingTimers: 0,
      });
      expect(stage.timers.pendingCount(), "关停之后定时器队列是空的").toBe(0);
      // 被中止的那一问什么都不记：没有疑似、没有没答上，轨迹里只有那条消息
      expect(await eventsOf(own.db, "inspection")).toHaveLength(eventsBefore);
      expect((await entries(own.db, chat.sessionId)).map((row) => row.kind)).toEqual(["user"]);
      // 之后 review 一来就回；拨多远都不再探
      stage.app.inspection.service.review({
        sessionId: chat.sessionId,
        projectId: chat.projectId,
        seq: 2,
        text: SUSPICIOUS_TEXT,
        hits: [],
        traceId: undefined,
      });
      await stage.advance(10 * 60_000);
      expect(stage.fake.probeCalls()).toBe(probes);
      expect(stage.timers.pendingCount()).toBe(0);
      await own.close();
      closed = true;
    } finally {
      // 中间哪一步红了，都先收掉这个现场、再关库，不留挂着的东西。
      await stage.app.inspection.service.shutdown();
      await stage.app.sessions.service.shutdown();
      await stage.app.queue.service.shutdown();
      await stage.fake.close();
      if (!closed) await own.close();
    }
  }, 60_000);
});
