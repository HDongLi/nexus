import { mkdir } from "node:fs/promises";

/**
 * 工程文档的总目录不在就建出来；建不出来就抛，启动到此为止（规格 PD-06，2026-12-03 T-0091；照 projects-root.ts 的做法）。
 * 排在连库之前：目录都建不出来，就不必再去动数据目录。每个工程的文档目录不在这里建——第一次有人往里写时模块自己建。
 * 请求路径上不写阻塞调用（铁律 10）：这里是启动期，但同样用异步的 mkdir，和 projects-root.ts 一致。
 */
export async function ensureProjectDocsRoot(root: string): Promise<void> {
  try {
    await mkdir(root, { recursive: true });
  } catch (err) {
    // 点名是哪一项配的：Node 只报路径上出问题的那一段，不说它是哪个配置项来的。
    throw new Error(`工程文档的总目录建不出来（PROJECT_DOCS_ROOT=${root}）`, { cause: err });
  }
}
