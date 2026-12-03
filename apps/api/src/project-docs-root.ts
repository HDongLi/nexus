import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * 工程文档的总目录不在就建出来；建不出来就抛，启动到此为止（规格 PD-06，2026-12-03 T-0091；照 projects-root.ts 的做法）。
 * 回总目录的**绝对路径**（2026-12-03 独立审查 D-06）：配置项可以是相对路径（不设 DATA_DIR 时缺省就是 `.data` 下面的），
 * 而工程文件页要把这个位置显示给人、人再抄给代理（规格 PD-04）——相对路径要知道平台的工作目录才找得到。
 * 组合根拿回的应当是这里的返回值，不是配置里的原样。
 * 排在连库之前：目录都建不出来，就不必再去动数据目录。每个工程的文档目录不在这里建——第一次有人往里写时模块自己建。
 * 请求路径上不写阻塞调用（铁律 10）：这里是启动期，但同样用异步的 mkdir，和 projects-root.ts 一致。
 */
export async function ensureProjectDocsRoot(root: string): Promise<string> {
  const absolute = resolve(root);
  try {
    await mkdir(absolute, { recursive: true });
  } catch (err) {
    // 点名是哪一项配的：Node 只报路径上出问题的那一段，不说它是哪个配置项来的。
    throw new Error(`工程文档的总目录建不出来（PROJECT_DOCS_ROOT=${root}）`, { cause: err });
  }
  return absolute;
}
