import { bind, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { declaredLength } from "./http-files.ts";
import { callerOf, failure, guard } from "./reply.ts";
import type { UploadRow } from "./schema.ts";
import type { UploadRecordShape } from "./schemas.ts";
import { isFailure, type ProjectDocsContext } from "./shared.ts";
import type { ProjectDocsService } from "./service.ts";
import {
  appendDocUploadChunkRoute,
  beginDocUploadRoute,
  failDocUploadRoute,
  finishDocUploadRoute,
  probeDocUploadRoute,
} from "./upload-routes.ts";

/**
 * 上传的五条路由绑到用例上（设计 10「契约」的路由表第 14 到 18 条，2026-12-03 T-0091）。
 * 处理函数只做三件事：解析入参、调用用例、把结果翻话（reply.ts）。追加一片的请求体是原始字节，
 * 这里把请求体的流本身交给用例，不读、不缓冲（设计 10「一片怎么落盘」）。
 */

/** 接口上的一条上传记录（规格的 UploadRecord 十键）：收场时刻没有是 null（2026-12-03 勘误）。 */
export function toUploadRecord(row: UploadRow): UploadRecordShape {
  return {
    id: row.id,
    projectId: row.projectId,
    path: row.path,
    declaredBytes: row.declaredBytes,
    receivedBytes: row.receivedBytes,
    // 库上的检查约束只许那四个值。
    status: row.status as UploadRecordShape["status"],
    reason: row.reason,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt === null ? null : row.finishedAt.toISOString(),
  };
}

export function uploadBindings(
  service: ProjectDocsService,
  ctx: ProjectDocsContext,
): AnyRouteBinding[] {
  type C = Context<AppEnv>;
  const run = (c: C, step: string, projectId: string, body: () => Promise<Response>) =>
    guard(c, ctx, step, projectId, body);
  const trace = (c: C): string => c.get("requestId");

  return [
    bind(probeDocUploadRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "probe", projectId, async () => {
        const probed = await service.probe(callerOf(c), projectId, c.req.valid("query").path);
        return isFailure(probed) ? failure(c, probed) : c.json(probed, 200);
      });
    }),
    bind(beginDocUploadRoute, (c) => {
      const { projectId } = c.req.valid("param");
      return run(c, "begin", projectId, async () => {
        const { path, size, overwrite } = c.req.valid("json");
        const begun = await service.begin(callerOf(c), projectId, { path, size, overwrite });
        if (isFailure(begun)) return failure(c, begun);
        if (begun.kind === "conflict")
          return c.json({ upload: null, conflict: true, size: begun.size }, 200);
        const upload = toUploadRecord(begun.upload);
        // 新建是 201、offset 是 0；续传没有新建记录所以是 200，offset 和 size 都是盘上字节数（设计 10「契约」）。
        return begun.kind === "created"
          ? c.json({ upload, offset: 0 }, 201)
          : c.json({ upload, conflict: false, size: begun.size, offset: begun.size }, 200);
      });
    }),
    bind(appendDocUploadChunkRoute, (c) => {
      const { projectId, uploadId } = c.req.valid("param");
      return run(c, "append", projectId, async () => {
        const { offset, replace } = c.req.valid("query");
        const accepted = await service.append(callerOf(c), projectId, uploadId, {
          offset,
          replace: replace === "1",
          body: c.req.raw.body,
          contentLength: declaredLength(c.req.header("content-length")),
        });
        return isFailure(accepted) ? failure(c, accepted) : c.json(accepted, 200);
      });
    }),
    bind(finishDocUploadRoute, (c) => {
      const { projectId, uploadId } = c.req.valid("param");
      return run(c, "finish", projectId, async () => {
        const finished = await service.finish(
          callerOf(c),
          projectId,
          uploadId,
          c.req.valid("json").size,
          trace(c),
        );
        if (isFailure(finished)) return failure(c, finished);
        return c.json({ upload: toUploadRecord(finished.upload), entry: finished.entry }, 200);
      });
    }),
    bind(failDocUploadRoute, (c) => {
      const { projectId, uploadId } = c.req.valid("param");
      return run(c, "fail", projectId, async () => {
        const failed = await service.fail(
          callerOf(c),
          projectId,
          uploadId,
          c.req.valid("json").error,
        );
        return isFailure(failed)
          ? failure(c, failed)
          : c.json({ upload: toUploadRecord(failed.upload) }, 200);
      });
    }),
  ];
}
