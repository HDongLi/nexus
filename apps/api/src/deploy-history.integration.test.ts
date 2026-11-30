import type { DatabaseHandle, Db } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { bindingCount, releaseIdOf, releaseRow, releaseRowsOf } from "./testing/deploy-tables.ts";
import { BUILD, mark, ready, sawCommand } from "./testing/deploy-flow.ts";
import { createTestDatabase, type Reply } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 移除绑定与库的引用约束（规格 RL-23、RL-19，并入 RL-57「发布期间的改动」里的移除）：
 * 有在途的发布时移不掉；发布历史不随绑定删；还有绑定的服务器删不掉，是库拒绝的，系统只把它翻译成那个码。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("移除绑定（规格 RL-23）", () => {
  it("发起到一半时移除：409 deploy_release_in_flight、绑定还在；收场后移除：200、绑定数减一；之前的发布记录还在，bindingId 是空串", async () => {
    const { alice, chief } = stage;
    const { projectId, bindingId, host } = await ready(
      stage,
      "remove",
      declaration({ build: BUILD }),
    );
    const entry = {
      host: host.host,
      step: "step" as const,
      commandIncludes: BUILD,
      outcome: "hang" as const,
    };
    stage.fake.script.push(entry);
    const at = mark(stage);
    const id = releaseIdOf(await alice.release(bindingId));
    await waitFor("构建那一条命令", () => sawCommand(stage, BUILD, at));
    const before = await bindingCount(db());
    const refused = await chief.remove(bindingId);
    expect(refused.status).toBe(409);
    expect(refused.error?.code).toBe("deploy_release_in_flight");
    expect(await bindingCount(db())).toBe(before);

    stage.fake.script.pop();
    stage.fake.releaseHanging();
    await stage.settled();
    expect((await chief.remove(bindingId)).status).toBe(200);
    expect(await bindingCount(db())).toBe(before - 1);
    expect((await releaseRow(db(), id))?.binding_id).toBeNull();
    const detail = await alice.detail(id);
    expect(detail.status).toBe(200);
    expect((detail.body as { release: { bindingId: string } }).release.bindingId).toBe("");
    const list = (await alice.releases(`?projectId=${projectId}`)).body as {
      releases: Array<{ id: string; bindingId: string }>;
    };
    expect(list.releases.find((row) => row.id === id)?.bindingId).toBe("");
    // 再移除：404。
    expect((await chief.remove(bindingId)).status).toBe(404);
  }, 30_000);

  it("绕过接口直接删一个有发布历史的绑定行：库放行，历史的 binding_id 随之置空", async () => {
    const { bindingId } = await ready(stage, "remove-raw");
    const id = releaseIdOf(await stage.alice.release(bindingId));
    await stage.settled();
    await db().execute(sql`delete from deploy_bindings where id = ${bindingId}`);
    expect(await releaseRow(db(), id)).toMatchObject({ id, binding_id: null, status: "succeeded" });
  }, 30_000);
});

describe("删一台还有绑定的服务器（规格 RL-19）", () => {
  it("库的引用约束拒绝，翻成 409 servers_has_bindings，回应里不带约束名；停用的绑定也算；移走绑定之后删得掉，发布历史还留着这台、还读得到", async () => {
    const { alice, chief } = stage;
    const { projectId, serverId, bindingId } = await ready(stage, "fk");
    const id = releaseIdOf(await alice.release(bindingId));
    await stage.settled();
    const remove = (): Promise<Reply> =>
      chief.request(`/api/v1/servers/${serverId}`, { method: "DELETE" });

    const first = await remove();
    expect(first.status).toBe(409);
    expect(first.error?.code).toBe("servers_has_bindings");
    expect(JSON.stringify(first)).not.toContain("bindings_server_id");

    expect((await chief.disable(bindingId)).status).toBe(200);
    expect((await remove()).status).toBe(409);

    expect((await chief.remove(bindingId)).status).toBe(200);
    expect((await remove()).status).toBe(200);
    expect((await releaseRowsOf(db(), projectId)).map((row) => [row.id, row.server_id])).toEqual([
      [id, serverId],
    ]);
    // 服务器删了，历史还认得它、还读得到。
    const detail = await alice.detail(id);
    expect(detail.status).toBe(200);
    expect((detail.body as { release: { serverId: string } }).release.serverId).toBe(serverId);
  }, 30_000);
});
