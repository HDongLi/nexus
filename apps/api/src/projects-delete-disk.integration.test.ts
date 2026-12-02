import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eraseErrors, remove, stubErase } from "./testing/deletion.ts";
import { createTestDatabase } from "./testing/kit.ts";
import {
  clearProjects,
  createdId,
  create,
  listing,
  projectRoots,
  projectRows,
  restage,
  seedProject,
  stage,
  type Roots,
  type Troupe,
} from "./testing/projects.ts";

/**
 * 删的次序：磁盘（规格 P-43）。记录删掉之后才动磁盘：`<编号>.git` 先改名成 `<编号>.git.deleted-<时间戳>`、再删掉。
 * 真仓库那条用真的 git；失败的情形把模块注入的删目录那一步换成桩，不在操作系统上造「删不掉的目录」。
 * 应用不拨表，时间戳就是时钟的毫秒（T0）。
 */

let database: DatabaseHandle;
let roots: Roots;
const T0_MS = new Date("2026-11-27T00:00:00.000Z").getTime();

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
});

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

beforeEach(async () => {
  await clearProjects(database.db);
});

/** 甲的一个工程：build 为真用真 git 建（起四回进程），否则只种记录、配一个空的 <编号>.git 目录。 */
async function fixture(build: boolean) {
  const troupe = await stage(database.db, await roots.fresh());
  const id = build
    ? createdId(await create(troupe.api.app, troupe.alice.cookie, { slug: "alpha" }))
    : (
        await seedProject(
          database.db,
          { slug: "alpha", createdById: troupe.alice.user.id },
          troupe.root,
        )
      ).id;
  return { ...troupe, id };
}

/** 再装一个应用（换删目录那一步的桩），沿用登录和仓库根目录；工程编号照旧带着。 */
async function restageWith(
  troupe: Troupe & { id: string },
  erase: ReturnType<typeof stubErase>,
): Promise<Troupe & { id: string }> {
  return { ...(await restage(database.db, troupe.root, troupe, { erase })), id: troupe.id };
}

/** 根目录里一个邻居：另一个工程的空目录和一个杂物文件，删除不该碰它们。回排好的清单。 */
async function withNeighbors(root: string): Promise<string[]> {
  const neighbor = `${randomUUID()}.git`;
  await mkdir(join(root, neighbor), { recursive: true });
  await writeFile(join(root, "notes.txt"), "x", "utf8");
  return [neighbor, "notes.txt"].sort();
}

describe("磁盘（规格 P-43）", () => {
  it("真的 git 建的仓库：删后 <编号>.git 不在，也没有以 .deleted- 结尾的目录；日志里没有错误", async () => {
    const { api, id, root, alice } = await fixture(true);
    expect(await listing(root)).toEqual([`${id}.git`]);
    const reply = await remove(api.app, alice.cookie, id, "req-disk-1");
    expect(reply.status).toBe(200);
    expect(await listing(root)).toEqual([]);
    expect(eraseErrors(api)).toEqual([]);
    expect(await projectRows(database.db)).toEqual([]);
  }, 30_000);

  it("记调用的桩：只调了一次，带的是这个编号、根目录、时钟的毫秒；改名后的名字恰是 <编号>.git.deleted-<时间戳>；没碰别的路径", async () => {
    const built = await fixture(true);
    const neighbors = await withNeighbors(built.root);
    const erase = stubErase();
    const { api, id, alice } = await restageWith(built, erase);
    expect((await remove(api.app, alice.cookie, id)).status).toBe(200);
    expect(erase.calls).toEqual([{ root: built.root, id, timestamp: T0_MS }]);
    // 真实现把改名后的目录删了：根目录里只剩邻居，杂物文件也没动
    expect(await listing(built.root)).toEqual(neighbors);

    // 另一个工程：桩在删除那一步失败——留下来的就是改名后的那个目录，名字带着时钟的毫秒
    const second = await fixture(true);
    const failing = stubErase("remove");
    const again = await restageWith(second, failing);
    expect((await remove(again.api.app, again.alice.cookie, second.id)).status).toBe(200);
    expect(await listing(second.root)).toEqual([`${second.id}.git.deleted-${String(T0_MS)}`]);
    expect(failing.calls).toHaveLength(1);
  }, 60_000);

  it("删除失败的桩：记录没了、接口 200、日志里恰有一条带请求号和工程编号的错误；改名后的目录留着", async () => {
    const built = await fixture(false);
    const { api, id, alice } = await restageWith(built, stubErase("remove"));
    const reply = await remove(api.app, alice.cookie, id, "req-fail-remove");
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ ok: true });
    expect(await projectRows(database.db)).toEqual([]);
    expect(await listing(built.root)).toEqual([`${id}.git.deleted-${String(T0_MS)}`]);
    const errors = eraseErrors(api);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      requestId: "req-fail-remove",
      projectId: id,
      step: "remove",
    });
    // 底层原因在日志里（不回给调用方：回应体里只有 ok）
    expect(JSON.stringify(errors[0])).toContain("桩：删除失败");
  });

  it("改名就失败的桩：同样——记录没了、200、一条带请求号和工程编号的错误；顶着自己名字的目录留着", async () => {
    const built = await fixture(false);
    const { api, id, alice } = await restageWith(built, stubErase("rename"));
    const reply = await remove(api.app, alice.cookie, id, "req-fail-rename");
    expect(reply.status).toBe(200);
    expect(await projectRows(database.db)).toEqual([]);
    expect(await listing(built.root)).toEqual([`${id}.git`]);
    const errors = eraseErrors(api);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      requestId: "req-fail-rename",
      projectId: id,
      step: "rename",
    });
  });

  it("目录事先就不在：200，日志里没有错误", async () => {
    const built = await fixture(false);
    await rm(join(built.root, `${built.id}.git`), { recursive: true, force: true });
    const { api, id, alice } = await restageWith(built, stubErase());
    expect((await remove(api.app, alice.cookie, id)).status).toBe(200);
    expect(await listing(built.root)).toEqual([]);
    expect(eraseErrors(api)).toEqual([]);
  });
});
