import type { DatabaseHandle, Db } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindingIdOf } from "./testing/deploy-tables.ts";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import { TWO_PATHS, deployed, locationOf, projectOf, readMap } from "./testing/data-map-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { seedGroup } from "./testing/people.ts";

/**
 * 备份是一个可替换的来源（规格 DM-50；设计 13 裁决 6：这一片只订形状、不接实现）。
 * 组合根不给来源时每处是 null（页面写「未接入备份」）；给了就原样给四个键；来源抛错也是 null、记一行日志。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

const LATEST = "2026-12-01T02:03:04.000Z";
const FAILED = "2026-11-30T23:59:59.000Z";
const SUMMARY = { count: 2, latestAt: LATEST, latestSize: 4096, lastFailedAt: FAILED };

/** 来源被问的先后不保证：按服务器编号排好再比。 */
const byServer = <T extends { serverId: string }>(rows: T[]): T[] =>
  [...rows].sort((a, b) => a.serverId.localeCompare(b.serverId));

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("备份是一个来源（规格 DM-50）", () => {
  it("没接来源（组合根显式传 backup: null）：每处 backup 是 null——不是空对象、不是四个键的零值", async () => {
    const local = await stageDeploy(db(), {
      dataDir: join(stage.dataDir, "backup-null"),
      projectsRoot: stage.projectsRoot,
      dataMap: { backup: null },
    });
    try {
      const spot = await deployed(local, "dm50-none");
      const location = locationOf(
        projectOf(await readMap(local, local.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(location.backup).toBeNull();
    } finally {
      await local.stop();
    }
  }, 60_000);

  it("换成回「两份、最新 T、最近一次失败 F」的桩：四个键逐个对上、原样给；只对调用者看得见的落点问，三个编号都对", async () => {
    const asked: Array<{ projectId: string; serverId: string; bindingId: string }> = [];
    const local = await stageDeploy(db(), {
      dataDir: join(stage.dataDir, "backup"),
      projectsRoot: stage.projectsRoot,
      dataMap: {
        backup: async (input) => {
          asked.push(input);
          return SUMMARY;
        },
      },
    });
    try {
      const projectId = await local.alice.newProject(fresh("dm50-proj"));
      await local.pushFiles(projectId, {
        "nexus.deploy.json": declaration(),
        "nexus.data.json": TWO_PATHS,
        "README.md": "# hello\n",
      });
      const nameA = fresh("dm50-a-srv");
      const nameB = fresh("dm50-b-srv");
      const serverA = await local.chief.server(nameA, { connection: ownHost("dm50-a") });
      const serverB = await local.chief.server(nameB, { connection: ownHost("dm50-b") });
      const bindingA = bindingIdOf(await local.chief.bind(projectId, serverA));
      const bindingB = bindingIdOf(await local.chief.bind(projectId, serverB));
      releaseOk(await local.alice.release(bindingA));
      await local.settled();
      releaseOk(await local.alice.release(bindingB));
      await local.settled();

      const mine = projectOf(await readMap(local, local.alice, projectId), projectId);
      expect(mine.locations.map((location) => location.backup)).toEqual([SUMMARY, SUMMARY]);
      // 来源是按绑定清单的次序问的（落点排好序是之后的事）：比的是集合，不比先后（2026-12-04 集成实弹）。
      expect(byServer(asked)).toEqual(
        byServer([
          { projectId, serverId: serverA, bindingId: bindingA },
          { projectId, serverId: serverB, bindingId: bindingB },
        ]),
      );
      expect(Object.keys(mine.locations[0]?.backup ?? {}).sort()).toEqual([
        "count",
        "lastFailedAt",
        "latestAt",
        "latestSize",
      ]);

      // 乙的组认领了 B：甲看不见那一处，来源不被问它；管理员看两处，两处都问。
      const group = await seedGroup(db(), {
        name: fresh("team-backup"),
        memberIds: [local.bob.id],
      });
      expect(
        (
          await local.chief.request(`/api/v1/groups/${group.id}/servers`, {
            method: "PUT",
            body: { serverIds: [serverB] },
          })
        ).status,
      ).toBe(200);
      asked.length = 0;
      const after = projectOf(await readMap(local, local.alice, projectId), projectId);
      expect(after.locations.map((location) => location.backup)).toEqual([SUMMARY]);
      expect(asked).toEqual([{ projectId, serverId: serverA, bindingId: bindingA }]);
      asked.length = 0;
      const admins = projectOf(await readMap(local, local.chief, projectId), projectId);
      expect(admins.locations.map((location) => location.backup)).toEqual([SUMMARY, SUMMARY]);
      expect(byServer(asked)).toEqual(
        byServer([
          { projectId, serverId: serverA, bindingId: bindingA },
          { projectId, serverId: serverB, bindingId: bindingB },
        ]),
      );
    } finally {
      await local.stop();
    }
  }, 120_000);

  it("换成「没接上」的桩（回 null）：backup 是 null", async () => {
    const local = await stageDeploy(db(), {
      dataDir: join(stage.dataDir, "backup-off"),
      projectsRoot: stage.projectsRoot,
      dataMap: { backup: async () => null },
    });
    try {
      const spot = await deployed(local, "dm50-off");
      const location = locationOf(
        projectOf(await readMap(local, local.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(location.backup).toBeNull();
    } finally {
      await local.stop();
    }
  }, 90_000);

  it("换成抛错的桩：backup 是 null、记一行 warn；读接口照常 200，报错原文不进响应", async () => {
    const local = await stageDeploy(db(), {
      dataDir: join(stage.dataDir, "backup-fail"),
      projectsRoot: stage.projectsRoot,
      dataMap: {
        backup: async () => {
          throw new Error("dz-backup-internal /srv/backups unreachable");
        },
      },
    });
    try {
      const spot = await deployed(local, "dm50-fail");
      const map = await readMap(local, local.alice, spot.projectId);
      const location = locationOf(projectOf(map, spot.projectId), spot.bindingId);
      expect(location.backup).toBeNull();
      expect(JSON.stringify(map)).not.toContain("dz-backup-internal");
      const warnings = local.app.log
        .entries()
        .filter((entry) => Number(entry.level) === 40)
        .map((entry) => entry as { msg?: string });
      expect(warnings.filter((entry) => entry.msg === "备份来源没有回话").length).toBeGreaterThan(
        0,
      );
    } finally {
      await local.stop();
    }
  }, 90_000);
});

function releaseOk(reply: { status: number; body: unknown }): void {
  if (reply.status !== 202)
    throw new Error(`发起没有回 202：${String(reply.status)} ${JSON.stringify(reply.body)}`);
}
