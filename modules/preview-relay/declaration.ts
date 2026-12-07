import { GitError, type GitRunner } from "@nexus/projects";
import { z } from "zod";

/**
 * 预览声明解析与提交头只读查询（PR-05、PR-11，设计 D2，2026-12-07）。
 * 优先从目标提交读 nexus.preview.json；不存在时回落复用 nexus.deploy.json（沿用 RL-26 严格形状，
 * 忽略其中的生产固定 port 与 migrations）。全程只读裸仓，绝不写仓库或改工作树。
 */

export const PREVIEW_DECLARATION_FILE = "nexus.preview.json";
export const DEPLOY_DECLARATION_FILE = "nexus.deploy.json";
export const DEFAULT_HEALTH_PATH = "/api/health";
export const COMMAND_MAX = 2000;
export const PATH_MAX = 512;
export const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

const CONTROL = /\p{Cc}|\u{2028}|\u{2029}/u;
const WHITESPACE = /\s/u;

const commandSchema = z
  .string()
  .min(1)
  .max(COMMAND_MAX)
  .refine((value: string) => !CONTROL.test(value), "1 到 2000 个字符的单行命令，不含控制字符")
  .refine((value: string) => value.trim() !== "", "去掉首尾空白后不能是空的");

const healthPathSchema = z
  .string()
  .min(1)
  .max(PATH_MAX)
  .refine(
    (value: string) =>
      value.startsWith("/") && /^[\x21-\x7e]+$/.test(value) && !value.includes("#"),
    "以 / 开头，只许可见 ASCII，不含空白和 #，至多 512 个字符",
  );

const migrationDirSchema = z
  .string()
  .min(1)
  .max(PATH_MAX)
  .refine((value: string) => {
    const trimmed = value.replace(/\/+$/, "");
    return (
      trimmed !== "" &&
      !WHITESPACE.test(trimmed) &&
      !CONTROL.test(trimmed) &&
      trimmed.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
    );
  }, "迁移目录必须是仓库内相对路径");

/** nexus.preview.json 严格形状（PR-05）。 */
export const previewDeclarationSchema = z.strictObject({
  start: commandSchema,
  build: commandSchema.optional(),
  healthPath: healthPathSchema.default(DEFAULT_HEALTH_PATH),
  readyTimeoutSeconds: z.number().int().min(5).max(300).optional(),
});

/** 回落 nexus.deploy.json 时的严格形状（沿用 RL-26，与发布模块独立自持不耦合）。 */
export const deployFallbackDeclarationSchema = z.strictObject({
  start: commandSchema,
  port: z.number().int().min(1).max(65535),
  healthPath: healthPathSchema.default(DEFAULT_HEALTH_PATH),
  build: commandSchema.optional(),
  migrations: z
    .strictObject({
      dir: migrationDirSchema,
      list: commandSchema,
      apply: commandSchema,
    })
    .optional(),
});

export interface PreviewDeclaration {
  source: "preview" | "deploy";
  start: string;
  build: string | undefined;
  healthPath: string;
  readyTimeoutSeconds: number | undefined;
}

export type ValidPreviewDeclaration = { ok: true; value: PreviewDeclaration } | { ok: false };

export function validatePreviewDeclaration(text: string): ValidPreviewDeclaration {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  const parsed = previewDeclarationSchema.safeParse(raw);
  if (!parsed.success) return { ok: false };
  return {
    ok: true,
    value: {
      source: "preview",
      start: parsed.data.start,
      build: parsed.data.build,
      healthPath: parsed.data.healthPath,
      readyTimeoutSeconds: parsed.data.readyTimeoutSeconds,
    },
  };
}

export function validateDeployFallbackDeclaration(text: string): ValidPreviewDeclaration {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  const parsed = deployFallbackDeclarationSchema.safeParse(raw);
  if (!parsed.success) return { ok: false };
  return {
    ok: true,
    value: {
      source: "deploy",
      start: parsed.data.start,
      build: parsed.data.build,
      healthPath: parsed.data.healthPath,
      readyTimeoutSeconds: undefined,
    },
  };
}

export type ReadPreviewDeclaration =
  | { ok: true; value: PreviewDeclaration }
  | { ok: false; reason: "declaration_missing" | "declaration_invalid" };

function isGitMissingPath(err: unknown): boolean {
  return err instanceof GitError && /does not exist/i.test(err.stderr);
}

/**
 * 从裸仓指定提交只读加载预览声明：先读 nexus.preview.json；不存在才回落读 nexus.deploy.json。
 * 若 nexus.preview.json 存在但格式非法，直接报 declaration_invalid，不静默回落（PR-05）。
 */
export async function readPreviewDeclaration(
  git: GitRunner,
  repoPath: string,
  commitId: string,
  onError?: ((err: unknown) => void) | undefined,
): Promise<ReadPreviewDeclaration> {
  try {
    const out = await git.run([
      "--git-dir",
      repoPath,
      "show",
      `${commitId}:${PREVIEW_DECLARATION_FILE}`,
    ]);
    const valid = validatePreviewDeclaration(out.stdout);
    return valid.ok
      ? { ok: true, value: valid.value }
      : { ok: false, reason: "declaration_invalid" };
  } catch (err) {
    if (!isGitMissingPath(err)) {
      onError?.(err);
      return { ok: false, reason: "declaration_invalid" };
    }
  }

  try {
    const out = await git.run([
      "--git-dir",
      repoPath,
      "show",
      `${commitId}:${DEPLOY_DECLARATION_FILE}`,
    ]);
    const valid = validateDeployFallbackDeclaration(out.stdout);
    return valid.ok
      ? { ok: true, value: valid.value }
      : { ok: false, reason: "declaration_invalid" };
  } catch (err) {
    if (isGitMissingPath(err)) return { ok: false, reason: "declaration_missing" };
    onError?.(err);
    return { ok: false, reason: "declaration_invalid" };
  }
}

/** 只读读取目标分支或引用的最新 40 位提交号（PR-06、PR-11）。 */
export async function readHeadCommit(
  git: GitRunner,
  repoPath: string,
  ref: string,
): Promise<string> {
  const { stdout } = await git.run(["--git-dir", repoPath, "log", "-1", "--format=%H", ref]);
  const commit = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!COMMIT_PATTERN.test(commit)) {
    throw new Error(`目标引用提交号不合法：${JSON.stringify(commit)}`);
  }
  return commit;
}
