import { isForeignKeyViolation, isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { McpGatewayError, mcpGatewayErrorCodes } from "./codes.ts";
import { gatewayCaseKey, PROJECT_SKILL_DELETED, PROJECT_SKILL_UPSERTED } from "./events.ts";
import { assertProjectGatewayAdmin } from "./project-capabilities.ts";
import { inspectSkillFields, normalizeSlug, normalizeTargetObjectTypes } from "./rules.ts";
import type { ProjectSkillRow } from "./schema.ts";
import type { CreateSkillInput, ProjectSkillShape, UpdateSkillInput } from "./schemas.ts";
import type { Caller, McpGatewayContext } from "./shared.ts";

/**
 * 工程专属自定义 Skill（SKILL.md）管理用例（2026-12-11 T-0127，设计 §4 序号 10..12；严守单文件 ≤ 400 行）。
 */

export function toProjectSkill(row: ProjectSkillRow): ProjectSkillShape {
  return {
    id: row.id,
    projectId: row.projectId,
    slug: row.slug,
    title: row.title,
    description: row.description,
    contentMarkdown: row.contentMarkdown,
    mutability: row.mutability,
    targetObjectTypes: [...row.targetObjectTypes],
    enabled: row.enabled,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function slugOrThrow(raw: string): string {
  const checked = normalizeSlug(raw);
  if (!checked.ok) {
    throw new McpGatewayError(400, mcpGatewayErrorCodes.invalidRequest, checked.reason);
  }
  return checked.slug;
}

function assertProjectSkillClean(
  ctx: McpGatewayContext,
  projectId: string,
  fields: { title: string; description: string; contentMarkdown: string },
): void {
  const scan = inspectSkillFields(fields, ctx.deps.inspect, projectId);
  if (scan.blocked) {
    throw new McpGatewayError(
      422,
      mcpGatewayErrorCodes.skillCredentialBlocked,
      "安检拦截：工程专属 Skill 内容疑似包含敏感凭据，已拒绝入库",
      { hits: scan.hits },
    );
  }
}

export async function createProjectSkill(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
  input: CreateSkillInput,
  traceId?: string,
): Promise<ProjectSkillShape> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  const slug = slugOrThrow(input.slug);
  const title = input.title.trim();
  const description = (input.description ?? "").trim();
  const contentMarkdown = input.contentMarkdown;
  const mutability = input.mutability ?? "read_only";
  const targetObjectTypes = normalizeTargetObjectTypes(input.targetObjectTypes);
  const enabled = input.enabled ?? true;
  assertProjectSkillClean(ctx, projectId, { title, description, contentMarkdown });

  const now = ctx.now();
  const created = await ctx.deps.db.transaction(async (tx) => {
    const dup = await ctx.deps.repo.projects.findSkillBySlugLower(tx, projectId, slug);
    if (dup !== undefined) {
      throw new McpGatewayError(
        409,
        mcpGatewayErrorCodes.slugTaken,
        `该工程下已存在同名 Skill「${slug}」`,
      );
    }
    let row: ProjectSkillRow;
    try {
      row = await ctx.deps.repo.projects.insertSkill(tx, {
        id: randomUUID(),
        projectId,
        slug,
        title,
        description,
        contentMarkdown,
        mutability,
        targetObjectTypes,
        enabled,
        createdById: caller.id,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err: unknown) {
      if (isForeignKeyViolation(err)) {
        throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "没有这个工程");
      }
      if (isUniqueViolation(err)) {
        throw new McpGatewayError(
          409,
          mcpGatewayErrorCodes.slugTaken,
          `该工程下已存在同名 Skill「${slug}」`,
        );
      }
      throw err;
    }
    await ctx.emit(
      tx,
      PROJECT_SKILL_UPSERTED,
      {
        projectId,
        skillId: row.id,
        slug: row.slug,
        mutability: row.mutability,
        targetObjectTypes: [...row.targetObjectTypes],
        enabled: row.enabled,
        actorId: caller.id,
        caseKey: gatewayCaseKey(projectId),
        title: `新建工程专属 Skill：${row.slug}`,
        summary: row.title,
        severity: "info",
      },
      { subject: row.id, traceId },
    );
    return row;
  });
  ctx.notifyEvents();
  return toProjectSkill(created);
}

export async function updateProjectSkill(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
  skillId: string,
  patch: UpdateSkillInput,
  traceId?: string,
): Promise<ProjectSkillShape> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  const updated = await ctx.deps.db.transaction(async (tx) => {
    const current = await ctx.deps.repo.projects.findSkillById(tx, skillId);
    if (current === undefined || current.projectId !== projectId) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的工程专属 Skill");
    }
    const slug = patch.slug === undefined ? current.slug : slugOrThrow(patch.slug);
    const title = patch.title === undefined ? current.title : patch.title.trim();
    const description =
      patch.description === undefined ? current.description : patch.description.trim();
    const contentMarkdown = patch.contentMarkdown ?? current.contentMarkdown;
    const mutability = patch.mutability ?? current.mutability;
    const targetObjectTypes =
      patch.targetObjectTypes === undefined
        ? [...current.targetObjectTypes]
        : normalizeTargetObjectTypes(patch.targetObjectTypes);
    const enabled = patch.enabled ?? current.enabled;
    assertProjectSkillClean(ctx, projectId, { title, description, contentMarkdown });

    if (
      slug === current.slug &&
      title === current.title &&
      description === current.description &&
      contentMarkdown === current.contentMarkdown &&
      mutability === current.mutability &&
      JSON.stringify(targetObjectTypes) === JSON.stringify(current.targetObjectTypes) &&
      enabled === current.enabled
    ) {
      return { row: current, changed: false };
    }
    if (slug !== current.slug) {
      const dup = await ctx.deps.repo.projects.findSkillBySlugLower(tx, projectId, slug);
      if (dup !== undefined && dup.id !== current.id) {
        throw new McpGatewayError(
          409,
          mcpGatewayErrorCodes.slugTaken,
          `该工程下已存在同名 Skill「${slug}」`,
        );
      }
    }
    let saved: ProjectSkillRow | undefined;
    try {
      saved = await ctx.deps.repo.projects.updateSkill(
        tx,
        skillId,
        { slug, title, description, contentMarkdown, mutability, targetObjectTypes, enabled },
        ctx.now(),
      );
    } catch (err: unknown) {
      if (isUniqueViolation(err)) {
        throw new McpGatewayError(
          409,
          mcpGatewayErrorCodes.slugTaken,
          `该工程下已存在同名 Skill「${slug}」`,
        );
      }
      throw err;
    }
    if (saved === undefined) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的工程专属 Skill");
    }
    await ctx.emit(
      tx,
      PROJECT_SKILL_UPSERTED,
      {
        projectId,
        skillId: saved.id,
        slug: saved.slug,
        mutability: saved.mutability,
        targetObjectTypes: [...saved.targetObjectTypes],
        enabled: saved.enabled,
        actorId: caller.id,
        caseKey: gatewayCaseKey(projectId),
        title: `更新工程专属 Skill：${saved.slug}`,
        summary: saved.title,
        severity: "info",
      },
      { subject: saved.id, traceId },
    );
    return { row: saved, changed: true };
  });
  if (updated.changed) ctx.notifyEvents();
  return toProjectSkill(updated.row);
}

export async function deleteProjectSkill(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
  skillId: string,
  traceId?: string,
): Promise<{ ok: true }> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  await ctx.deps.db.transaction(async (tx) => {
    const current = await ctx.deps.repo.projects.findSkillById(tx, skillId);
    if (current === undefined || current.projectId !== projectId) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的工程专属 Skill");
    }
    await ctx.deps.repo.projects.deleteSkill(tx, skillId);
    await ctx.emit(
      tx,
      PROJECT_SKILL_DELETED,
      {
        projectId,
        skillId: current.id,
        slug: current.slug,
        actorId: caller.id,
        caseKey: gatewayCaseKey(projectId),
        title: `删除工程专属 Skill：${current.slug}`,
        summary: current.title,
        severity: "info",
      },
      { subject: current.id, traceId },
    );
  });
  ctx.notifyEvents();
  return { ok: true };
}
