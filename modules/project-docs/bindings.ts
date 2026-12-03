import { bind, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { contentDisposition } from "./http-files.ts";
import { callerOf, failure, guard } from "./reply.ts";
import {
  copyDocEntryRoute,
  createDocDirectoryRoute,
  createDocFileRoute,
  deleteDocEntryRoute,
  downloadDocFileRoute,
  listDocEntriesRoute,
  listDocFoldersRoute,
  moveDocEntryRoute,
  readDocContentRoute,
  readDocLocationRoute,
  renameDocEntryRoute,
  searchDocEntriesRoute,
  writeDocContentRoute,
} from "./routes.ts";
import { isFailure, type ProjectDocsContext } from "./shared.ts";
import type { ProjectDocsService } from "./service.ts";

/**
 * 浏览与管理的十三条路由绑到用例上（设计 10「契约」的路由表第 1 到 13 条，2026-12-03 T-0091）。
 * 处理函数只做三件事：解析入参、调用用例、把结果翻话（reply.ts）。index.ts 把这份清单汇进模块。
 * 十八条路由每条先在用例里问工程模块的判定：看不见一律 404，和编号不存在回得逐字一样（规格 PD-03）。
 */

export function projectDocsBindings(
  service: ProjectDocsService,
  ctx: ProjectDocsContext,
): AnyRouteBinding[] {
  type C = Context<AppEnv>;
  const run = (c: C, step: string, projectId: string, body: () => Promise<Response>) =>
    guard(c, ctx, step, projectId, body);
  const trace = (c: C): string => c.get("requestId");

  return [
    bind(listDocEntriesRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "list", projectId, async () => {
        const listed = await service.list(callerOf(c), projectId, c.req.valid("query").path);
        return isFailure(listed) ? failure(c, listed) : c.json(listed, 200);
      });
    }),
    bind(listDocFoldersRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "folders", projectId, async () => {
        const listed = await service.folders(callerOf(c), projectId, c.req.valid("query").path);
        return isFailure(listed) ? failure(c, listed) : c.json(listed, 200);
      });
    }),
    bind(createDocDirectoryRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "createDirectory", projectId, async () => {
        const made = await service.createDirectory(
          callerOf(c),
          projectId,
          c.req.valid("json").path,
          trace(c),
        );
        return isFailure(made) ? failure(c, made) : c.json(made, 201);
      });
    }),
    bind(createDocFileRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "createFile", projectId, async () => {
        const made = await service.createFile(
          callerOf(c),
          projectId,
          c.req.valid("json").path,
          trace(c),
        );
        return isFailure(made) ? failure(c, made) : c.json(made, 201);
      });
    }),
    bind(renameDocEntryRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "rename", projectId, async () => {
        const { path, name } = c.req.valid("json");
        const renamed = await service.rename(callerOf(c), projectId, path, name, trace(c));
        return isFailure(renamed) ? failure(c, renamed) : c.json(renamed, 200);
      });
    }),
    bind(copyDocEntryRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "copy", projectId, async () => {
        const { path, destination } = c.req.valid("json");
        const copied = await service.copy(callerOf(c), projectId, path, destination, trace(c));
        return isFailure(copied) ? failure(c, copied) : c.json(copied, 201);
      });
    }),
    bind(moveDocEntryRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "move", projectId, async () => {
        const { path, destination } = c.req.valid("json");
        const moved = await service.move(callerOf(c), projectId, path, destination, trace(c));
        return isFailure(moved) ? failure(c, moved) : c.json(moved, 200);
      });
    }),
    bind(deleteDocEntryRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "remove", projectId, async () => {
        const removed = await service.remove(
          callerOf(c),
          projectId,
          c.req.valid("query").path,
          trace(c),
        );
        return isFailure(removed) ? failure(c, removed) : c.json(removed, 200);
      });
    }),
    bind(downloadDocFileRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "download", projectId, async () => {
        const file = await service.download(callerOf(c), projectId, c.req.valid("query").path);
        if (isFailure(file)) return failure(c, file);
        // 三个头（设计 10「下载」）：类型按文件名猜、长度是 stat 那一刻的、Content-Disposition 只带最后一段。不做 Range。
        return new Response(file.body, {
          headers: {
            "content-type": file.mimeType,
            "content-length": String(file.length),
            "content-disposition": contentDisposition(file.name),
          },
        });
      });
    }),
    bind(readDocContentRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "readText", projectId, async () => {
        const text = await service.readText(callerOf(c), projectId, c.req.valid("query").path);
        return isFailure(text) ? failure(c, text) : c.json(text, 200);
      });
    }),
    bind(writeDocContentRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "writeText", projectId, async () => {
        const { path, content } = c.req.valid("json");
        const written = await service.writeText(callerOf(c), projectId, path, content, trace(c));
        return isFailure(written) ? failure(c, written) : c.json(written, 200);
      });
    }),
    bind(searchDocEntriesRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "search", projectId, async () => {
        const found = await service.search(callerOf(c), projectId, c.req.valid("query").q);
        return isFailure(found) ? failure(c, found) : c.json(found, 200);
      });
    }),
    bind(readDocLocationRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "location", projectId, async () => {
        const location = await service.location(callerOf(c), projectId);
        return isFailure(location) ? failure(c, location) : c.json({ location }, 200);
      });
    }),
  ];
}
