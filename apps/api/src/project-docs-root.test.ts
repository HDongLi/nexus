import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureProjectDocsRoot } from "./project-docs-root.ts";

/**
 * 工程文档的总目录启动时建出来（规格 PD-06，2026-12-03 T-0091）：不碰数据库，只用临时目录。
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
  it("不在就建出来（连着上一级一起），已经在也不报错", async () => {
    const base = await fresh();
    const root = join(base, "data", "project-docs");
    await ensureProjectDocsRoot(root);
    expect((await stat(root)).isDirectory()).toBe(true);
    await expect(ensureProjectDocsRoot(root)).resolves.toBeUndefined();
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
