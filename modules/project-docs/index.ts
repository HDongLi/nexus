import type { AnyRouteBinding } from "@nexus/http-kit";
import { projectDocsBindings } from "./bindings.ts";
import { createNodeFiles } from "./fs-ops.ts";
import {
  createProjectDocsContext,
  resolveProjectDocsDeps,
  type ProjectDocsDeps,
  type ResolvedProjectDocsDeps,
} from "./shared.ts";
import { createProjectDocsService, type ProjectDocsService } from "./service.ts";
import { uploadBindings } from "./upload-bindings.ts";

/**
 * 本模块唯一出口（任务书 §5.3）。别的模块和应用只准 import 这一个文件，依赖方向检查会拦下伸进来的手。
 * index.ts 只汇总（admin-bindings.ts 的先例）：十八条路由的处理函数在 bindings.ts、upload-bindings.ts，用例在各用例文件。
 * 对工程模块零 import：看不看得见由组合根把 service.canSee 接进来（设计 10「模块边界」）。
 */

/** 模块交给应用挂载的东西：绑好处理函数的路由、用例（清扫挂在它上面）。 */
export interface ProjectDocsModule {
  bindings: readonly AnyRouteBinding[];
  service: ProjectDocsService;
}

export function createProjectDocsModule(deps: ProjectDocsDeps): ProjectDocsModule {
  // 真实现由这里传进 resolve：fs-ops.ts 为了类型引用本文件的兄弟 shared.ts，shared.ts 不回头 import 它（模块依赖必须无环）。
  const resolved: ResolvedProjectDocsDeps = resolveProjectDocsDeps(
    deps,
    deps.files ?? createNodeFiles(deps.root),
  );
  const ctx = createProjectDocsContext(resolved);
  const service = createProjectDocsService(ctx);
  return {
    service,
    bindings: [...projectDocsBindings(service, ctx), ...uploadBindings(service, ctx)],
  };
}

// ---- 出口：组合根、测试、端到端的小抄要用的 ----

export { projectDocsContract } from "./routes-contract.ts";
export { projectDocsErrorCodes } from "./codes.ts";
export { createProjectDocsRepo } from "./repo.ts";
export type { ProjectDocsRepo } from "./repo.ts";
export { projectDocsUploads, UPLOAD_STATUSES } from "./schema.ts";
export type { UploadRow, UploadStatus } from "./schema.ts";
export { toUploadRecord } from "./upload-bindings.ts";
export type { ProjectDocsService, Removed } from "./service.ts";
export { DEFAULT_TUNING } from "./shared.ts";
export type {
  Caller,
  Files,
  FsChild,
  FsStat,
  ProjectDocsDeps,
  ProjectDocsLog,
  ProjectDocsTuning,
  Resolution,
  WriteHandle,
} from "./shared.ts";
export type { BeginResult } from "./begin.ts";
export type { ChunkInput, ChunkResult, UploadLocks } from "./append.ts";
export type { FinishResult } from "./settle.ts";
export type { Sweeper } from "./sweeper.ts";
export type { Download } from "./download.ts";
export { CHANGE_ACTIONS, ENTRY_CHANGED, ENTRY_DELETED, FILE_UPLOADED } from "./events.ts";
export type { ChangeAction, EntryKind } from "./events.ts";
export { createNodeFiles } from "./fs-ops.ts";
export { normalizeRelativePath, uniqueNameCandidates } from "./rules.ts";
export { mimeTypeOf } from "./mime.ts";
export { contentDisposition } from "./http-files.ts";
