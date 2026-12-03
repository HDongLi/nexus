import { isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import type { UploadRow } from "./schema.ts";
import { sentences, uploadReasons } from "./sentences.ts";
import {
  entryPathOr,
  isFailure,
  missOf,
  PROJECT_NOT_FOUND,
  relativeOr,
  visible,
  type Caller,
  type Failure,
  type ProjectDocsContext,
} from "./shared.ts";

/**
 * 探测、开传，和上传记录的认领（规格 PD-12 到 PD-15；设计 10「五个动作」，2026-12-03 T-0091）。
 * 上传记录按它所属的工程判，不按创建人判（规格 PD-42）：看得见工程的人就接得上任何一条上传中的记录。
 */

export type BeginResult =
  /** 新建（201）：offset 是 0。 */
  | { kind: "created"; upload: UploadRow }
  /** 续传（200）：offset 是盘上字节数，由处理函数从 size 里给。 */
  | { kind: "resumed"; upload: UploadRow; size: number }
  /** 冲突（200）：不开记录，盘上不动，交给人选。 */
  | { kind: "conflict"; size: number }
  | Failure;

/** 盘上这个路径的字节数：没有文件（含工程目录还没建）是 0；是文件夹 400；越出 400。 */
export async function diskSize(
  ctx: ProjectDocsContext,
  projectId: string,
  path: string,
): Promise<{ size: number } | Failure> {
  const resolved = await ctx.deps.files.resolveRead(projectId, path);
  if (!resolved.ok) return resolved.reason === "missing" ? { size: 0 } : missOf(resolved.reason);
  const stat = await ctx.deps.files.stat(resolved.absolute);
  if (stat === undefined) return { size: 0 };
  if (stat.kind !== "file")
    return { error: "path_invalid", message: sentences.pathInvalid.notFile };
  return { size: stat.size };
}

/** 探测（规格 PD-12）：照路径墙读的规则解析之后 stat。什么都不建，不碰库。 */
export async function probeUpload(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string,
): Promise<{ size: number } | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const path = relativeOr(rawPath);
  if (typeof path !== "string") return path;
  return diskSize(ctx, projectId, path);
}

/**
 * 开传（规格 PD-13、PD-14、PD-15）。盘上是 0 字节或带了覆盖旗：一个事务里取消同路径上传中的旧记录、插一行（盘上的旧文件
 * 此刻不动，到第一片才截）。否则看这个路径最新的一条记录：申报长度等于这次、且它是上传中，或它是失败且盘上小于申报——续传；
 * 其余情形回冲突。撞上「一条路径一条上传中」的唯一索引就整段重来一次（第二次的取消那一句看得见对方已提交的行）。
 */
export async function beginUpload(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  input: { path: string; size: number; overwrite: boolean | undefined },
): Promise<BeginResult> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const path = entryPathOr(input.path);
  if (typeof path !== "string") return path;
  const disk = await diskSize(ctx, projectId, path);
  if (isFailure(disk)) return disk;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await startOrResume(ctx, caller, projectId, path, input, disk.size);
    } catch (err) {
      if (attempt === 0 && isUniqueViolation(err)) continue;
      throw err;
    }
  }
  throw new Error("开传重试了一次还是撞上唯一索引");
}

async function startOrResume(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  path: string,
  input: { size: number; overwrite: boolean | undefined },
  size: number,
): Promise<BeginResult> {
  const { db, repo } = ctx.deps;
  const at = ctx.now();
  if (size === 0 || input.overwrite === true) {
    const id = randomUUID();
    const upload = await db.transaction(async (tx) => {
      await repo.cancelUploadingOnPath(tx, projectId, path, uploadReasons.superseded, at);
      return repo.insert(tx, {
        id,
        projectId,
        path,
        declaredBytes: input.size,
        status: "uploading",
        createdById: caller.id,
        createdAt: at,
        lastActiveAt: at,
      });
    });
    return { kind: "created", upload };
  }
  const latest = await repo.latestOnPath(db, projectId, path);
  const resumable =
    latest !== undefined &&
    latest.declaredBytes === input.size &&
    (latest.status === "uploading" || (latest.status === "failed" && size < input.size));
  if (!resumable) return { kind: "conflict", size };
  // 续传：记活动时刻；原是失败的改回上传中、清原因；申报长度不动（设计 10 的状态机）。
  const reopened = await repo.reopen(db, latest.id, at);
  return reopened === undefined
    ? { kind: "conflict", size }
    : { kind: "resumed", upload: reopened, size };
}

/**
 * 按编号认领一条上传中的记录（追加、收口、放弃共用）：看不见工程 404 not_found；记录不存在、不是上传中、
 * 或属于别的工程 404 project_docs_not_found——不说它属于谁（设计 10「五个动作」）。
 */
export async function ownUpload(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  uploadId: string,
): Promise<UploadRow | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const row = await ctx.deps.repo.findById(ctx.deps.db, uploadId);
  if (row === undefined || row.status !== "uploading" || row.projectId !== projectId) {
    return { error: "upload_not_found" };
  }
  return row;
}
