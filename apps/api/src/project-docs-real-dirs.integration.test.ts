import type { DatabaseHandle } from "@nexus/db";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, type Reply } from "./testing/kit.ts";
import {
  clearProjectDocs,
  docsEvents,
  entriesOf,
  entryOf,
  listDir,
  names,
  putFile,
  readDocFile,
} from "./testing/project-docs-data.ts";
import { DOCS, stageProjectDocs, type ProjectDocsStage } from "./testing/project-docs-stage.ts";
import { clearProjects } from "./testing/projects.ts";

/**
 * 路径墙「解析之后仍在工程目录之内」在真文件系统上的样子（规格 PD-07 最后一条；设计 10「文档根与路径墙」第 4、5 点，
 * 2026-12-03 T-0091）。指向外面的目录用**目录联接**：Windows 和 Linux 上建它都不要特权，两条平台都跑。
 * 文件符号链接在 Windows 上要开发者模式或管理员：先在临时目录里真建一次试水，建不了就整组跳过，原因写在组的名字里。
 * 不拿 process.platform 判——Windows 开了开发者模式的机器建得了，也该跑。
 */

let database: DatabaseHandle;
let stage: ProjectDocsStage;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageProjectDocs(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

beforeEach(async () => {
  await clearProjectDocs(database.db);
  await clearProjects(database.db);
});

/** 这台机器上建不建得了文件符号链接：先在临时目录里真建一次（设计 06b 的 probeSymlink 同款做法）。 */
const canSymlinkFiles = await (async (): Promise<boolean> => {
  const probe = await mkdtemp(join(tmpdir(), "nexus-docs-probe-"));
  try {
    await writeFile(join(probe, "target.txt"), "t");
    await symlink(join(probe, "target.txt"), join(probe, "link.txt"), "file");
    return true;
  } catch {
    return false;
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
})();

const OUTSIDE_SECRET = "outside-secret";

/** 文档根之外的一个目录，里面一个文件；用完要删。 */
async function outsideDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-docs-outside-"));
  await writeFile(join(dir, "secret.txt"), OUTSIDE_SECRET);
  return dir;
}

describe("指向文档根之外的目录联接（规格 PD-07；Windows 和 Linux 都跑）", () => {
  it("工程目录里有一条指向外面的联接：列根看得见它的名字（文件夹在前）；经它列目录、下载、读写、探测、开传、改名、复制、移动、删除都是 400；搜索搜不到外面的；外面的东西一个字节没动", async () => {
    const outside = await outsideDir();
    try {
      const { alice } = stage;
      const projectId = await alice.newProject("link-outside");
      const base = DOCS(projectId);
      await putFile(stage.root, projectId, "inside.txt", "in");
      await symlink(outside, join(stage.dirOf(projectId), "外链"), "junction");
      const root = await alice.request(base.entries);
      expect(root.status).toBe(200);
      expect(names(root)).toEqual(["外链", "inside.txt"]);

      const attempts: Array<[string, Promise<Reply>]> = [
        ["列目录", alice.request(`${base.entries}?path=${encodeURIComponent("外链")}`)],
        ["子文件夹", alice.request(`${base.tree}?path=${encodeURIComponent("外链")}`)],
        ["下载", alice.request(`${base.download}?path=${encodeURIComponent("外链/secret.txt")}`)],
        ["读文本", alice.request(`${base.content}?path=${encodeURIComponent("外链/secret.txt")}`)],
        [
          "写文本",
          alice.request(base.content, {
            method: "PUT",
            body: { path: "外链/secret.txt", content: "改写了" },
          }),
        ],
        ["探测", alice.probe(projectId, "外链/new.bin")],
        ["开传", alice.begin(projectId, "外链/new.bin", 3)],
        [
          "改名（经它）",
          alice.request(base.entries, {
            method: "PATCH",
            body: { path: "外链/secret.txt", name: "改名了.txt" },
          }),
        ],
        [
          "改名（它自己）",
          alice.request(base.entries, { method: "PATCH", body: { path: "外链", name: "挪了" } }),
        ],
        [
          "复制（源）",
          alice.request(base.copy, { method: "POST", body: { path: "外链/secret.txt" } }),
        ],
        [
          "移动（源）",
          alice.request(base.move, {
            method: "POST",
            body: { path: "外链/secret.txt", destination: "归档" },
          }),
        ],
        [
          "删除（经它）",
          alice.request(`${base.entries}?path=${encodeURIComponent("外链/secret.txt")}`, {
            method: "DELETE",
          }),
        ],
        [
          "删除（它自己）",
          alice.request(`${base.entries}?path=${encodeURIComponent("外链")}`, { method: "DELETE" }),
        ],
        [
          "复制（目标在它里面）",
          alice.request(base.copy, {
            method: "POST",
            body: { path: "inside.txt", destination: "外链" },
          }),
        ],
        [
          "移动（目标在它里面）",
          alice.request(base.move, {
            method: "POST",
            body: { path: "inside.txt", destination: "外链" },
          }),
        ],
        [
          "新建目录在它里面",
          alice.request(base.directories, { method: "POST", body: { path: "外链/新建" } }),
        ],
      ];
      for (const [name, pending] of attempts) {
        const reply = await pending;
        expect(reply.status, `${name}：${JSON.stringify(reply.body)}`).toBe(400);
        expect(reply.error?.code, name).toBe("project_docs_path_invalid");
      }
      // 搜索不走链接（外面的东西搜不到）；工程自己的文件照旧
      const found = await alice.request(`${base.search}?q=secret`);
      expect(found.status).toBe(200);
      expect(found.body).toEqual({ entries: [], truncated: false });
      expect(await (await alice.request(`${base.download}?path=inside.txt`)).body).toBe("in");
      // 外面的东西一个字节没动、没多没少
      expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe(OUTSIDE_SECRET);
      expect(await listDir(outside)).toEqual(["secret.txt"]);
      expect((await listDir(stage.dirOf(projectId))).sort()).toEqual(["inside.txt", "外链"].sort());
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("指向工程目录里另一个文件夹的联接：解析之后仍在工程目录之内，经它列目录、下载都成", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("link-inside");
    const base = DOCS(projectId);
    await putFile(stage.root, projectId, "资料/a.txt", "same");
    await symlink(
      join(stage.dirOf(projectId), "资料"),
      join(stage.dirOf(projectId), "别名"),
      "junction",
    );
    const through = await alice.request(`${base.entries}?path=${encodeURIComponent("别名")}`);
    expect(through.status).toBe(200);
    expect(names(through)).toEqual(["别名/a.txt"]);
    const download = await alice.request(
      `${base.download}?path=${encodeURIComponent("别名/a.txt")}`,
    );
    expect(download.status).toBe(200);
    expect(download.body).toBe("same");
    // 经联接写文本：写的是工程目录里那个文件
    const written = await alice.request(base.content, {
      method: "PUT",
      body: { path: "别名/a.txt", content: "改了" },
    });
    expect(written.status).toBe(200);
    expect((await readDocFile(stage.root, projectId, "资料/a.txt")).toString()).toBe("改了");
  });
});

describe.skipIf(!canSymlinkFiles)(
  "经文件符号链接（这台机器建不了文件符号链接就跳过：Windows 上要开发者模式或管理员）",
  () => {
    it("工程目录里有一条指向外面文件的符号链接：下载、读文本、写文本都是 400；列目录里看得到它的名字；外面的文件没动", async () => {
      const outside = await outsideDir();
      try {
        const { alice } = stage;
        const projectId = await alice.newProject("link-file-outside");
        const base = DOCS(projectId);
        await putFile(stage.root, projectId, "inside.txt", "in");
        await symlink(
          join(outside, "secret.txt"),
          join(stage.dirOf(projectId), "偷看.txt"),
          "file",
        );
        const root = await alice.request(base.entries);
        expect(names(root)).toEqual(["inside.txt", "偷看.txt"]);
        for (const reply of await Promise.all([
          alice.request(`${base.download}?path=${encodeURIComponent("偷看.txt")}`),
          alice.request(`${base.content}?path=${encodeURIComponent("偷看.txt")}`),
          alice.request(base.content, {
            method: "PUT",
            body: { path: "偷看.txt", content: "改写了" },
          }),
        ])) {
          expect(reply.status, JSON.stringify(reply.body)).toBe(400);
          expect(reply.error?.code).toBe("project_docs_path_invalid");
        }
        expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe(OUTSIDE_SECRET);
        expect(await listDir(outside)).toEqual(["secret.txt"]);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it("指向工程目录里另一个文件的符号链接：解析之后仍在工程目录之内，下载得到同一个内容", async () => {
      const { alice } = stage;
      const projectId = await alice.newProject("link-file-inside");
      const base = DOCS(projectId);
      await putFile(stage.root, projectId, "a.txt", "same");
      await symlink(
        join(stage.dirOf(projectId), "a.txt"),
        join(stage.dirOf(projectId), "别名.txt"),
        "file",
      );
      const download = await alice.request(
        `${base.download}?path=${encodeURIComponent("别名.txt")}`,
      );
      expect(download.status).toBe(200);
      expect(download.body).toBe("same");
    });
  },
);

describe("断了的链接、经过链接的总目录（2026-12-03 独立审查 D-03、D-04）", () => {
  it("子文件夹里有一条断了的链接：列上一级、目录树、搜索都照常（断链不算子文件夹）；列那个文件夹自己时断链按一个文件列出来", async () => {
    const { alice } = stage;
    const projectId = await alice.newProject("link-broken");
    const base = DOCS(projectId);
    await putFile(stage.root, projectId, "子/留.txt", "k");
    await symlink(
      join(stage.dirOf(projectId), "没有这个目录"),
      join(stage.dirOf(projectId), "子", "断链"),
      "junction",
    );
    // 原先这一步是 404「没有这个文件或文件夹」：算「子」的 hasChildren 时跟着断链 stat 抛了 ENOENT
    const root = await alice.request(base.entries);
    expect(root.status).toBe(200);
    expect(names(root)).toEqual(["子"]);
    expect(entriesOf(root)[0]).toMatchObject({ kind: "directory", hasChildren: false });
    const tree = await alice.request(base.tree);
    expect(tree.status).toBe(200);
    expect(names(tree)).toEqual(["子"]);
    const found = await alice.request(`${base.search}?q=${encodeURIComponent("子")}`);
    expect(found.status).toBe(200);
    // 搜索只按名字：留.txt 的名字里没有「子」
    expect(names(found)).toEqual(["子"]);
    const inner = await alice.request(`${base.entries}?path=${encodeURIComponent("子")}`);
    expect(inner.status).toBe(200);
    // 两个都是文件，按名字排
    expect(names(inner)).toEqual(["子/断链", "子/留.txt"]);
    expect(entriesOf(inner).find((entry) => entry.name === "断链")).toMatchObject({
      kind: "file",
      hasChildren: false,
    });
  });

  it("总目录自己经过一条目录联接：移到它自己所在的文件夹不改名、不发事件；变空的上级一路清到工程目录；删完变空的文件夹也清（和普通的根一致）", async () => {
    const holder = await mkdtemp(join(tmpdir(), "nexus-docs-linkroot-"));
    try {
      const real = join(holder, "真目录");
      const link = join(holder, "联接");
      await mkdir(real);
      await symlink(real, link, "junction");
      const local = await stageProjectDocs(database.db, { root: link, troupe: stage });
      try {
        const { alice } = local;
        const projectId = await alice.newProject("link-root");
        const base = DOCS(projectId);
        const disk = (...parts: string[]): string => join(real, projectId, ...parts);
        await putFile(real, projectId, "b.txt", "b");
        await putFile(real, projectId, "a/c.txt", "c");
        await putFile(real, projectId, "a/sub/d.txt", "d");
        // 给出位置回的是配置的那个位置（经联接的写法），模块内部比较用解析之后的真实路径
        const shown = await alice.request(base.location);
        expect((shown.body as { location: string }).location).toBe(local.dirOf(projectId));
        // 移到它自己所在的文件夹（destination 省略就是文档根）：什么都不动、不发事件
        // （原先：比较的两边一个解析过一个没解析，被当成撞名，b.txt 被改名成 b (1).txt，还发了一条 moved）
        const same = await alice.request(base.move, {
          method: "POST",
          body: { path: "b.txt" },
          requestId: "link-root-1",
        });
        expect(same.status).toBe(200);
        expect(entryOf(same).path).toBe("b.txt");
        expect(await listDir(disk())).toEqual(["a", "b.txt"]);
        expect(await docsEvents(database.db)).toEqual([]);
        // 把 a/sub/d.txt 移到文档根：a/sub 空了，一路清掉（原先一级都不清）
        const up = await alice.request(base.move, {
          method: "POST",
          body: { path: "a/sub/d.txt" },
        });
        expect(entryOf(up).path).toBe("d.txt");
        expect(await listDir(disk("a"))).toEqual(["c.txt"]);
        // 删 a/c.txt：a 空了，也清掉
        const removed = await alice.request(
          `${base.entries}?path=${encodeURIComponent("a/c.txt")}`,
          {
            method: "DELETE",
          },
        );
        expect(removed.status).toBe(200);
        expect(await listDir(disk())).toEqual(["b.txt", "d.txt"]);
        // 路径墙照旧：工程目录里一条指向外面的联接，经它列目录还是 400
        const outside = await outsideDir();
        try {
          await symlink(outside, disk("外面"), "junction");
          const through = await alice.request(`${base.entries}?path=${encodeURIComponent("外面")}`);
          expect(through.status).toBe(400);
          expect(through.error?.code).toBe("project_docs_path_invalid");
        } finally {
          await rm(outside, { recursive: true, force: true });
        }
      } finally {
        await local.close();
      }
    } finally {
      await rm(holder, { recursive: true, force: true });
    }
  });
});
