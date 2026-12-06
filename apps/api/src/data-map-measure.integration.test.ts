import type { DatabaseHandle, Db } from "@nexus/db";
import type { Executor } from "@nexus/servers";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stageDeploy, type DeployStage } from "./testing/deploy-stage.ts";
import { ownHost } from "./testing/deploy-flow.ts";
import {
  TWO_PATHS,
  dataDeclaration,
  deployed,
  locationOf,
  locationRows,
  measureRound,
  projectOf,
  readMap,
} from "./testing/data-map-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 测量轮量什么、量不到怎么说（规格 DM-32 到 DM-35；设计 13「量服务器上的文件」）。
 * 一轮怎么跑、只读别人、读接口只读库在 data-map-rounds 里；声明从哪一份提交里读、数据根目录在 data-map-declaration 里
 * （单文件不超 400 行拆开的）。
 * 执行器是数据服务器套假执行器，时钟和定时器是假的；等条件用 whenIdle 加拨表，不睡固定时长。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;
const measureCalls = (host: string): number =>
  stage.dataFake.calls.filter((call) => call.script === "measure" && call.host === host).length;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

const THREE = dataDeclaration([
  ["data/app.db", "file"],
  ["files/pdfs", "dir"],
  ["gone.txt", "file"],
]);

describe("量什么、怎么量（规格 DM-32、DM-33、DM-34）", () => {
  it("五条路径逐字段对上：库文件带侧车、目录（大小空、时刻有）、不在的、声明是文件实际是目录、一条权限不够（同一落点的另一条照常）", async () => {
    const spot = await deployed(
      stage,
      "dm32",
      dataDeclaration([
        ["data/app.db", "file", "主库"],
        ["files/pdfs", "dir"],
        ["gone.txt", "file"],
        ["looks-dir.db", "file"],
        ["locked.db", "file"],
      ]),
    );
    stage.dataFake.location(spot.host.host, spot.projectId).paths = {
      "data/app.db": {
        size: 4096,
        modifiedAt: 1_700_000_000,
        sidecars: { wal: { size: 12, modifiedAt: 1_700_000_001 } },
      },
      "files/pdfs": { modifiedAt: 1_700_000_002 },
      "gone.txt": { state: "missing" },
      "looks-dir.db": { isDir: true },
      "locked.db": { state: "unreadable", reason: "permission" },
    };
    stage.clock.tick(60_000);
    await measureRound(stage);
    const location = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(location.paths).toEqual([
      {
        path: "data/app.db",
        kind: "file",
        state: "present",
        isDir: false,
        size: 4096,
        modifiedAt: "2023-11-14T22:13:20.000Z",
        sidecars: {
          wal: { size: 12, modifiedAt: "2023-11-14T22:13:21.000Z" },
          shm: null,
          journal: null,
        },
        reason: "",
      },
      {
        path: "files/pdfs",
        kind: "dir",
        state: "present",
        isDir: true,
        size: null,
        modifiedAt: "2023-11-14T22:13:22.000Z",
        sidecars: null,
        reason: "",
      },
      {
        path: "gone.txt",
        kind: "file",
        state: "missing",
        isDir: false,
        size: null,
        modifiedAt: "",
        sidecars: null,
        reason: "",
      },
      {
        path: "looks-dir.db",
        kind: "file",
        state: "present",
        isDir: true,
        size: null,
        modifiedAt: expect.any(String),
        sidecars: { wal: null, shm: null, journal: null },
        reason: "",
      },
      {
        path: "locked.db",
        kind: "file",
        state: "unreadable",
        isDir: false,
        size: null,
        modifiedAt: "",
        sidecars: { wal: null, shm: null, journal: null },
        reason: "权限不够，量不到",
      },
    ]);
    // 声明里的备注不进回应：回应里只有路径的形状（规格 DM-32 的八个键）。
    expect(JSON.stringify(location.paths)).not.toContain("主库");
  }, 60_000);

  it("声明路径在服务器上是个符号链接（2026-12-04 审查 D-01）：脚本的规矩是量目标——编排在数据服务器上的真脚本那一行（目标 10 字节、目标的时刻、侧车经链接也是目标的）读回就是目标的", async () => {
    const spot = await deployed(stage, "dm32-link", dataDeclaration([["data/app.db", "file"]]));
    // 真脚本（stat -L）对「app.db → 10 字节、时刻 T 的文件；app.db-wal → 1 字节、时刻 T+1」回的那一行，照 data-map-probe
    // 在建得了链接的机器上的实跑抄。不带 -L 时头两格是目标路径那串字符的长度和建链接的时刻——这里钉的是平台该记下什么。
    const target = 1_700_000_007;
    const row = [
      "0",
      "0",
      "present",
      "file",
      "10",
      String(target),
      "1",
      String(target + 1),
      "",
      "",
      "",
      "",
      "",
    ].join("\t");
    stage.dataFake.script.push({
      host: spot.host.host,
      script: "measure",
      outcome: "ok",
      stdout: `${row}\n`,
    });
    stage.clock.tick(60_000);
    await measureRound(stage);
    stage.dataFake.script.pop();
    const location = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(location.problem).toBe("");
    expect(location.paths).toEqual([
      {
        path: "data/app.db",
        kind: "file",
        state: "present",
        isDir: false,
        size: 10,
        modifiedAt: new Date(target * 1000).toISOString(),
        sidecars: {
          wal: { size: 1, modifiedAt: new Date((target + 1) * 1000).toISOString() },
          shm: null,
          journal: null,
        },
        reason: "",
      },
    ]);
  }, 60_000);

  it("平台没配部署钥匙：每处 problem 含「钥匙」、执行器一次没调、measuredAt 空串；声明照样读到（deployed）；审计那一侧 reason 含「没量成」和「钥匙」", async () => {
    let runs = 0;
    const unkeyed: Executor = {
      configured: false,
      run: () => {
        runs += 1;
        return Promise.reject(new Error("没钥匙不该碰执行器"));
      },
      upload: () => Promise.reject(new Error("没钥匙不该传文件")),
      download: () => Promise.reject(new Error("没钥匙不该取文件")),
    };
    const local = await stageDeploy(db(), {
      dataDir: join(stage.dataDir, "nokey"),
      projectsRoot: stage.projectsRoot,
      dataMap: { executor: unkeyed },
    });
    try {
      const spot = await deployed(local, "nokey");
      const location = locationOf(
        projectOf(await readMap(local, local.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(location.problem).toBe("平台没有配部署钥匙");
      expect(location.measuredAt).toBe("");
      expect(location.paths).toEqual([]);
      expect(location.declaration).toMatchObject({ source: "deployed", commit: spot.head });
      expect(location.audit).toEqual({
        checkedAt: "",
        findings: [],
        reason: "完整性检查没有量成：平台没有配部署钥匙",
      });
      expect(runs).toBe(0);
    } finally {
      await local.stop();
    }
  }, 60_000);

  it("数据服务器挂起：10 秒内收场，problem 是「10 秒内没有回应」；上一轮量到的 paths 和 measuredAt 原样留着", async () => {
    const spot = await deployed(stage, "hang", TWO_PATHS);
    const first = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(first.measuredAt).not.toBe("");
    stage.dataFake.script.push({ host: spot.host.host, script: "measure", outcome: "timeout" });
    const before = measureCalls(spot.host.host);
    const round = stage.app.dataMap.measure.runRound();
    await waitFor("量文件的那一条挂起了", () => measureCalls(spot.host.host) === before + 1);
    stage.clock.tick(10_000);
    stage.timers.fire();
    await round;
    await stage.app.dataMap.service.whenIdle();
    stage.dataFake.script.pop();
    const after = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(after.problem).toBe("10 秒内没有回应");
    expect(after.measuredAt, "量不到的那一轮不动 measured_at").toBe(first.measuredAt);
    expect(JSON.stringify(after.paths)).toBe(JSON.stringify(first.paths));
  }, 60_000);

  it("数据服务器回了一段读不懂的输出：problem 说「读不懂的结果」，paths 和 measuredAt 原样留着，原文一个字不进回应", async () => {
    const spot = await deployed(stage, "garble", TWO_PATHS);
    const first = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    const noise = "dz-internal-host /srv/apps/secret.db 4096";
    stage.dataFake.script.push({
      host: spot.host.host,
      script: "measure",
      outcome: "ok",
      stdout: `${noise}\nnot a row at all\n`,
    });
    stage.clock.tick(60_000);
    await measureRound(stage);
    stage.dataFake.script.pop();
    const after = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(after.problem).toBe("量文件的命令回了读不懂的结果");
    expect(after.measuredAt).toBe(first.measuredAt);
    expect(JSON.stringify(await readMap(stage, stage.alice, spot.projectId))).not.toContain(
      "dz-internal-host",
    );
  }, 60_000);
});

describe("连不上时怎么说（规格 DM-35）", () => {
  it("量成一轮再连不上：paths 与上一轮逐字相等、measuredAt 不变、problem 是「连不上这台服务器」；再量成：problem 空串、measuredAt 更新", async () => {
    const spot = await deployed(stage, "dm35", THREE);
    const first = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    stage.dataFake.script.push({ host: spot.host.host, script: "measure", outcome: "unreachable" });
    stage.clock.tick(60_000);
    await measureRound(stage);
    const down = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(down.problem).toBe("连不上这台服务器");
    expect(down.measuredAt).toBe(first.measuredAt);
    expect(JSON.stringify(down.paths)).toBe(JSON.stringify(first.paths));
    expect(down.paths).toHaveLength(3);
    // 执行器的原话（仿 OpenSSH 的那一行，带主机名）只在日志里，带着这一轮的编号。
    const logged = stage.app.log
      .entries()
      .filter((entry) => entry.level === 40)
      .map((entry) => JSON.stringify(entry));
    expect(
      logged.some((line) => line.includes("Connection refused") && line.includes("roundId")),
    ).toBe(true);
    expect(JSON.stringify(down)).not.toContain(spot.host.host);
    stage.dataFake.script.pop();
    stage.clock.tick(60_000);
    await measureRound(stage);
    const up = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(up.problem).toBe("");
    expect(up.measuredAt).toBe(stage.clock.now().toISOString());
  }, 60_000);

  it("从没量到就连不上：paths 空、measuredAt 空串、problem 有话、声明照样是发成那一版的；换回好了就有了", async () => {
    const host = ownHost("dm35-fresh");
    // 不限脚本：发成即量的测量、审计两条都连不上。
    stage.dataFake.script.push({ host: host.host, outcome: "unreachable" });
    const spot = await deployed(stage, "dm35-fresh", TWO_PATHS, host);
    const location = locationOf(
      projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
      spot.bindingId,
    );
    expect(location).toMatchObject({
      measuredAt: "",
      paths: [],
      problem: "连不上这台服务器",
      declaration: { source: "deployed", commit: spot.head },
    });
    expect(location.audit.reason).toBe("完整性检查没有量成：连不上这台服务器");
    stage.dataFake.script.pop();
    await measureRound(stage);
    expect(
      locationOf(
        projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      ),
    ).toMatchObject({ problem: "", measuredAt: stage.clock.now().toISOString() });
    expect((await locationRows(db(), [spot.bindingId]))[0]?.measured_at).not.toBeNull();
  }, 60_000);
});
