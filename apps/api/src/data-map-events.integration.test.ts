import { AUDIT_SCRIPT, MEASURE_SCRIPT, SCRIPT_ARG0 } from "@nexus/data-map";
import type { DatabaseHandle, Db } from "@nexus/db";
import type { Executor } from "@nexus/servers";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeployStage, DeployStageOptions } from "./testing/deploy-stage.ts";
import { stageDeploy } from "./testing/deploy-stage.ts";
import { ownHost } from "./testing/deploy-flow.ts";
import {
  TWO_PATHS,
  deployed,
  locationOf,
  measureRound,
  projectOf,
  readMap,
} from "./testing/data-map-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 不出路径、不出秘密、不出原文（规格 DM-06）；只读别人（规格 DM-07）。原文（服务器上的路径、内部主机名、命令的原始输出）
 * 只进日志、带着轮次编号；响应里只有平台写的人话。数据地图发给执行器的每一条命令都是那两支常量脚本，脚本里没有写操作。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

/** 仿一台内部主机在标准错误、标准输出里漏出来的东西：服务器上的路径、内部主机名。 */
const INTERNAL_HOST = "dz-internal-host";
const SERVER_PATH = "/srv/apps/0123abcd-1111-2222-3333-444444444444/data/app.db";
const LEAK = `${INTERNAL_HOST}: stat: ${SERVER_PATH}: Permission denied`;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

const warnings = (app: DeployStage): string[] =>
  app.app.log
    .entries()
    .filter((entry) => Number(entry.level) >= 40)
    .map((entry) => JSON.stringify(entry));

/** 另装一个现场（共用这个库和工程根目录）：收尾由调用方 stop。 */
const localStage = (name: string, dataMap: DeployStageOptions["dataMap"]): Promise<DeployStage> =>
  stageDeploy(db(), {
    dataDir: join(stage.dataDir, name),
    projectsRoot: stage.projectsRoot,
    ...(dataMap === undefined ? {} : { dataMap }),
  });

describe("不出路径、不出秘密、不出原文（规格 DM-06）", () => {
  it("量文件的命令在输出里带服务器上的路径和内部主机名：响应正文一个字没有；日志里有那一行原文和轮次编号", async () => {
    const spot = await deployed(stage, "leak-out");
    const epoch = Math.floor(stage.clock.now().getTime() / 1000);
    stage.dataFake.script.push({
      host: spot.host.host,
      script: "measure",
      outcome: "ok",
      stdout: `0\t0\tpresent\tfile\t4096\t${String(epoch)}\t\t\t\t\t\t\t\n${INTERNAL_HOST} ${SERVER_PATH} 4096\n`,
    });
    stage.clock.tick(60_000);
    await measureRound(stage);
    stage.dataFake.script.pop();
    const map = await readMap(stage, stage.alice, spot.projectId);
    const location = locationOf(projectOf(map, spot.projectId), spot.bindingId);
    expect(location.paths[0]).toMatchObject({ path: "data/app.db", state: "present", size: 4096 });
    for (const secret of [INTERNAL_HOST, SERVER_PATH, "/srv/apps"])
      expect(JSON.stringify(map)).not.toContain(secret);
    const logged = warnings(stage).filter(
      (line) => line.includes(INTERNAL_HOST) && line.includes(SERVER_PATH),
    );
    expect(logged, "原文连着轮次编号在日志里").toHaveLength(1);
    expect(logged[0]).toContain("roundId");
  }, 60_000);

  it("量文件的命令在标准错误里报了服务器上的路径：响应里只有平台写的那一句（problem），日志里有报错原文和轮次编号、没有整条命令", async () => {
    const spot = await deployed(stage, "leak-err");
    stage.dataFake.script.push({
      host: spot.host.host,
      script: "measure",
      outcome: "fail",
      stderr: LEAK,
    });
    stage.clock.tick(60_000);
    await measureRound(stage);
    stage.dataFake.script.pop();
    const map = await readMap(stage, stage.alice, spot.projectId);
    const location = locationOf(projectOf(map, spot.projectId), spot.bindingId);
    expect(location.problem).toBe("量文件的命令在这台服务器上没有跑成");
    for (const secret of [INTERNAL_HOST, SERVER_PATH, LEAK])
      expect(JSON.stringify(map)).not.toContain(secret);
    const logged = warnings(stage).filter((line) => line.includes(LEAK));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("量文件的命令没有跑成");
    expect(logged[0]).toContain("roundId");
    // 日志里的报错不带 command（那是远端命令的全部参数）：脚本原文没有跟着进这一行。
    expect(logged[0]).not.toContain(SCRIPT_ARG0);
  }, 60_000);

  it("完整性检查的命令失败：audit.reason 是「没有量成」加那一句（说清是哪一支命令）；原文只进日志；失败的响应体里也只有三个键", async () => {
    // 发成那一刻的审计就是失败的：这一处从没量成过。
    const host = ownHost("leak-audit");
    stage.dataFake.script.push({ host: host.host, script: "audit", outcome: "fail", stderr: LEAK });
    const spot = await deployed(stage, "leak-audit", TWO_PATHS, host);
    stage.dataFake.script.pop();
    const map = await readMap(stage, stage.alice, spot.projectId);
    const location = locationOf(projectOf(map, spot.projectId), spot.bindingId);
    expect(location.audit).toEqual({
      checkedAt: "",
      findings: [],
      reason: "完整性检查没有量成：完整性检查的命令在这台服务器上没有跑成",
    });
    for (const secret of [INTERNAL_HOST, SERVER_PATH, LEAK])
      expect(JSON.stringify(map)).not.toContain(secret);
    const logged = warnings(stage).filter(
      (line) => line.includes(LEAK) && line.includes("完整性检查的命令没有跑成"),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("roundId");
    const missing = await stage.alice.request(
      "/api/v1/data-map?projectId=00000000-0000-4000-8000-000000000000",
    );
    expect(missing.status).toBe(404);
    expect(Object.keys(missing.body as { error: unknown })).toEqual(["error"]);
    expect(Object.keys((missing.body as { error: unknown }).error as object).sort()).toEqual([
      "code",
      "message",
      "requestId",
    ]);
  }, 60_000);
});

describe("只读别人（规格 DM-07）", () => {
  it("发成即量、一轮测量、一轮审计：数据地图发给执行器的每一条命令都是那两支常量脚本（sh -c 常量、$0 是 nexus-data-map），脚本里没有写操作、不提权", async () => {
    const seen: string[][] = [];
    let delegate: Executor | undefined;
    const recording: Executor = {
      get configured() {
        return (delegate as Executor).configured;
      },
      run: (target, command, options) => {
        seen.push([...command]);
        return (delegate as Executor).run(target, command, options);
      },
      upload: () => Promise.reject(new Error("数据地图不传文件")),
      download: () => Promise.reject(new Error("数据地图不取文件")),
    };
    const local = await localStage("recorded", { executor: recording });
    try {
      delegate = local.dataFake.executor;
      await deployed(local, "recorded");
      local.clock.tick(60_000);
      await measureRound(local);
      await local.app.dataMap.audit.runRound();
      await local.app.dataMap.service.whenIdle();
      expect(seen.length).toBeGreaterThanOrEqual(5);
      const scripts = new Set(seen.map((command) => command[2]));
      expect([...scripts].sort()).toEqual([AUDIT_SCRIPT, MEASURE_SCRIPT].sort());
      for (const command of seen) {
        expect(command.slice(0, 2)).toEqual(["sh", "-c"]);
        expect(command[3]).toBe(SCRIPT_ARG0);
        expect(command[4]).toMatch(/^\/[A-Za-z0-9_@%+=:,./-]+$/);
      }
      for (const script of [MEASURE_SCRIPT, AUDIT_SCRIPT]) {
        // 同 RL-28 的断言法：按命令特征——没有改东西的命令，没有提权，没有重定向写文件。
        expect(script).not.toMatch(
          /\b(sudo|rm|mkdir|mv|ln|cp|touch|tee|chmod|chown|kill|systemctl)\b/,
        );
        expect(script).not.toMatch(/[^2>]> /);
      }
    } finally {
      await local.stop();
    }
  }, 90_000);
});
