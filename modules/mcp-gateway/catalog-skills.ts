import { isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { toGlobalMcpServer } from "./catalog-servers.ts";
import { McpGatewayError, mcpGatewayErrorCodes } from "./codes.ts";
import { CATALOG_SKILL_DELETED, CATALOG_SKILL_UPSERTED } from "./events.ts";
import {
  inspectSkillFields,
  normalizeSlug,
  normalizeTargetObjectTypes,
  ZERO_PROJECT_ID,
} from "./rules.ts";
import type { GlobalSkillRow } from "./schema.ts";
import type {
  CreateSkillInput,
  GlobalMcpServerShape,
  GlobalSkillShape,
  UpdateSkillInput,
} from "./schemas.ts";
import type { Caller, McpGatewayContext } from "./shared.ts";

/**
 * 全局可信目录查询与全局 Skill 模板管理用例（2026-12-11 T-0127，设计 §4 序号 1..4；严守单文件 ≤ 400 行）。
 */

export function toGlobalSkill(row: GlobalSkillRow): GlobalSkillShape {
  return {
    id: row.id,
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

function assertGlobalSkillClean(
  ctx: McpGatewayContext,
  fields: { title: string; description: string; contentMarkdown: string },
): void {
  const scan = inspectSkillFields(fields, ctx.deps.inspect, ZERO_PROJECT_ID);
  if (scan.blocked) {
    throw new McpGatewayError(
      422,
      mcpGatewayErrorCodes.skillCredentialBlocked,
      "安检拦截：Skill 内容疑似包含硬编码敏感凭据，禁止写入目录",
      { hits: scan.hits },
    );
  }
}

export async function getCatalog(
  ctx: McpGatewayContext,
  caller: Caller,
): Promise<{ skills: GlobalSkillShape[]; servers: GlobalMcpServerShape[] }> {
  if (!caller.isAdmin) {
    const administered = await ctx.deps.listAdministeredProjectIds(caller.id);
    if (administered.length === 0) {
      throw new McpGatewayError(
        403,
        mcpGatewayErrorCodes.forbidden,
        "仅系统管理员或工程管理员可查看全局可信能力目录",
      );
    }
  }
  const [skills, servers] = await Promise.all([
    ctx.deps.repo.catalog.listSkills(ctx.deps.db),
    ctx.deps.repo.catalog.listServers(ctx.deps.db),
  ]);
  return {
    skills: skills.map(toGlobalSkill),
    servers: servers.map(toGlobalMcpServer),
  };
}

export async function createGlobalSkill(
  ctx: McpGatewayContext,
  actorId: string,
  input: CreateSkillInput,
  traceId?: string,
): Promise<GlobalSkillShape> {
  const slug = slugOrThrow(input.slug);
  const title = input.title.trim();
  const description = (input.description ?? "").trim();
  const contentMarkdown = input.contentMarkdown;
  const mutability = input.mutability ?? "read_only";
  const targetObjectTypes = normalizeTargetObjectTypes(input.targetObjectTypes);
  const enabled = input.enabled ?? true;
  assertGlobalSkillClean(ctx, { title, description, contentMarkdown });

  const now = ctx.now();
  const created = await ctx.deps.db.transaction(async (tx) => {
    const dup = await ctx.deps.repo.catalog.findSkillBySlugLower(tx, slug);
    if (dup !== undefined) {
      throw new McpGatewayError(
        409,
        mcpGatewayErrorCodes.slugTaken,
        `全局 Skill 短名「${slug}」已被占用`,
      );
    }
    let row: GlobalSkillRow;
    try {
      row = await ctx.deps.repo.catalog.insertSkill(tx, {
        id: randomUUID(),
        slug,
        title,
        description,
        contentMarkdown,
        mutability,
        targetObjectTypes,
        enabled,
        createdById: actorId,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err: unknown) {
      if (isUniqueViolation(err)) {
        throw new McpGatewayError(
          409,
          mcpGatewayErrorCodes.slugTaken,
          `全局 Skill 短名「${slug}」已被占用`,
        );
      }
      throw err;
    }
    await ctx.emit(
      tx,
      CATALOG_SKILL_UPSERTED,
      {
        skillId: row.id,
        slug: row.slug,
        mutability: row.mutability,
        targetObjectTypes: [...row.targetObjectTypes],
        enabled: row.enabled,
        actorId,
        title: `登记全局可信 Skill：${row.slug}`,
        summary: row.title,
        severity: "info",
      },
      { subject: row.id, traceId },
    );
    return row;
  });
  ctx.notifyEvents();
  return toGlobalSkill(created);
}

export async function updateGlobalSkill(
  ctx: McpGatewayContext,
  actorId: string,
  skillId: string,
  patch: UpdateSkillInput,
  traceId?: string,
): Promise<GlobalSkillShape> {
  const updated = await ctx.deps.db.transaction(async (tx) => {
    const current = await ctx.deps.repo.catalog.findSkillById(tx, skillId);
    if (current === undefined) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的全局 Skill");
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
    assertGlobalSkillClean(ctx, { title, description, contentMarkdown });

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
      const dup = await ctx.deps.repo.catalog.findSkillBySlugLower(tx, slug);
      if (dup !== undefined && dup.id !== current.id) {
        throw new McpGatewayError(
          409,
          mcpGatewayErrorCodes.slugTaken,
          `全局 Skill 短名「${slug}」已被占用`,
        );
      }
    }
    let saved: GlobalSkillRow | undefined;
    try {
      saved = await ctx.deps.repo.catalog.updateSkill(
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
          `全局 Skill 短名「${slug}」已被占用`,
        );
      }
      throw err;
    }
    if (saved === undefined) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的全局 Skill");
    }
    await ctx.emit(
      tx,
      CATALOG_SKILL_UPSERTED,
      {
        skillId: saved.id,
        slug: saved.slug,
        mutability: saved.mutability,
        targetObjectTypes: [...saved.targetObjectTypes],
        enabled: saved.enabled,
        actorId,
        title: `更新全局可信 Skill：${saved.slug}`,
        summary: saved.title,
        severity: "info",
      },
      { subject: saved.id, traceId },
    );
    return { row: saved, changed: true };
  });
  if (updated.changed) ctx.notifyEvents();
  return toGlobalSkill(updated.row);
}

export async function deleteGlobalSkill(
  ctx: McpGatewayContext,
  actorId: string,
  skillId: string,
  traceId?: string,
): Promise<{ ok: true }> {
  await ctx.deps.db.transaction(async (tx) => {
    const current = await ctx.deps.repo.catalog.findSkillById(tx, skillId);
    if (current === undefined) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的全局 Skill");
    }
    await ctx.deps.repo.catalog.deleteSkill(tx, skillId);
    await ctx.emit(
      tx,
      CATALOG_SKILL_DELETED,
      {
        skillId: current.id,
        slug: current.slug,
        actorId,
        title: `删除全局可信 Skill：${current.slug}`,
        summary: current.title,
        severity: "info",
      },
      { subject: current.id, traceId },
    );
  });
  ctx.notifyEvents();
  return { ok: true };
}
