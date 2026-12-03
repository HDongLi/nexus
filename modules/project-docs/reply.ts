import { fail, requireUser, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { projectDocsErrorCodes } from "./codes.ts";
import { fsFamily, sentences } from "./sentences.ts";
import type { Caller, Failure, ProjectDocsContext } from "./shared.ts";

/**
 * 处理函数共用的翻话（设计 10「契约」「人话句子」，2026-12-03 T-0091）：用例的结局翻成回应。
 * 两份绑定文件（bindings.ts、upload-bindings.ts）都从这里拿，index.ts 不参与。
 * `message` 只出自 sentences.ts：文件系统报错的原文永不进回应（它带着绝对路径，规格 PD-04）。
 */

/** 当前登录的人加他所属的组（组编号由访问闸放进请求上下文）。 */
export function callerOf(c: Context<AppEnv>): Caller {
  const user = requireUser(c);
  return { id: user.id, isAdmin: user.isAdmin, groupIds: c.get("groupIds") ?? [] };
}

/** 一个失败结局翻成回应：码、状态码、一句话都对上设计 10 的表。 */
export function failure(c: Context<AppEnv>, result: Failure): Response {
  switch (result.error) {
    case "not_found":
      return fail(c, 404, "not_found", result.message);
    case "path_invalid":
      return fail(c, 400, projectDocsErrorCodes.pathInvalid, result.message);
    case "conflict":
      return fail(c, 409, projectDocsErrorCodes.conflict, result.message);
    case "too_large":
      return fail(c, 413, projectDocsErrorCodes.tooLarge, sentences.tooLarge(result.limitBytes));
    case "not_text":
      return fail(c, 422, projectDocsErrorCodes.notText, sentences.notText);
    case "upload_not_found":
      return fail(c, 404, projectDocsErrorCodes.uploadNotFound, sentences.uploadNotFound);
    case "offset_mismatch":
      return fail(
        c,
        409,
        projectDocsErrorCodes.offsetMismatch,
        sentences.offsetMismatch(result.size),
      );
    case "size_mismatch":
      return fail(
        c,
        409,
        projectDocsErrorCodes.sizeMismatch,
        sentences.sizeMismatch(result.size, result.declared),
      );
    case "bad_request":
      return fail(c, 400, "invalid_request", result.message);
  }
}

/** 归了族的文件系统报错翻成失败结局（设计 10「人话句子」的归族表）。 */
function familyFailure(family: "missing" | "exists" | "not_dir" | "too_long"): Failure {
  switch (family) {
    case "missing":
      return { error: "not_found", message: sentences.entryNotFound };
    case "exists":
      return { error: "conflict", message: sentences.conflict };
    case "not_dir":
      return { error: "path_invalid", message: sentences.pathInvalid.notFolder };
    case "too_long":
      return { error: "path_invalid", message: sentences.pathInvalid.name };
  }
}

/**
 * 用例抛出来的错（多半是文件系统的）：归族——找不到 404、已存在 409、那一段是另一种东西 400、名字太长 400；
 * 其余记错误日志（原文连同请求号、工程编号）回 500 的固定文案。数据库的错、事件写不进去的错都走最后这一支。
 */
export function thrown(
  c: Context<AppEnv>,
  ctx: ProjectDocsContext,
  step: string,
  projectId: string | undefined,
  err: unknown,
): Response {
  const ids = { requestId: c.get("requestId"), projectId };
  const family = fsFamily(err);
  if (family === "other") {
    ctx.report(step, ids, err);
    return fail(c, 500, "internal_error", sentences.internal);
  }
  // 归了族的是「碰上了」而不是故障（两个请求同时挑中同一个名字之类）：记一条警告就够。
  ctx.deps.log.warn(
    { ...ids, step, code: (err as { code?: unknown }).code },
    "工程文档的操作碰上了文件系统的拒绝",
  );
  return failure(c, familyFailure(family));
}

/** 处理函数的壳：用例抛出来的错在这里翻成回应，不往应用层的 500 那一路漏原文。 */
export async function guard(
  c: Context<AppEnv>,
  ctx: ProjectDocsContext,
  step: string,
  projectId: string | undefined,
  run: () => Promise<Response>,
): Promise<Response> {
  try {
    return await run();
  } catch (err) {
    return thrown(c, ctx, step, projectId, err);
  }
}
