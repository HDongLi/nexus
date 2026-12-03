import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureProjectDocsRoot } from "./project-docs-root.ts";

/**
 * 工程文档的总目录启动时建出来（规格 PD-06，2026-12-03 T-0091）：不碰数据库，只用临时目录。
 * 配成相对路径时回绝对路径（2026-12-03 独立审查 D-06：给出位置那条要显示给人、抄给代理）。
 */

const created: string[] = [];
const fresh = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-project-docs-root-"));
  created.push(dir);
  return dir;
};

afterEach(async () => {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("工程文档的总目录", () => {
  it("不在就建出来（连着上一级一起），已经在也不报错；回的是绝对路径", async () => {
    const base = await fresh();
    const root = join(base, "data", "project-docs");
    await expect(ensureProjectDocsRoot(root)).resolves.toBe(root);
    expect((await stat(root)).isDirectory()).toBe(true);
    await expect(ensureProjectDocsRoot(root)).resolves.toBe(root);
    expect(isAbsolute(root)).toBe(true);
  });

  it("配成相对路径：按平台当前的工作目录 resolve 成绝对路径再建出来，回绝对路径（给出位置那条要拿它显示给人）", async () => {
    // 不改工作目录（vitest 的工作进程里不一定改得了）：就在当前目录下建一个带记号的目录，用完删掉。
    const name = ".nexus-project-docs-root-relative";
    created.push(resolve(name));
    const got = await ensureProjectDocsRoot(name);
    expect(isAbsolute(got)).toBe(true);
    expect(got).toBe(resolve(name));
    expect((await stat(got)).isDirectory()).toBe(true);
  });

  it("建不出来就抛，话里点名是哪一项配的；原因留在 cause 上", async () => {
    const base = await fresh();
    const blocker = join(base, "blocker");
    await writeFile(blocker, "not a directory", "utf8");
    const attempt = ensureProjectDocsRoot(join(blocker, "project-docs"));
    await expect(attempt).rejects.toThrow(/PROJECT_DOCS_ROOT/);
    await attempt.catch((err: Error) => {
      expect(err.cause).toBeInstanceOf(Error);
    });
  });
});
