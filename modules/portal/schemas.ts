import { healthSchema } from "@nexus/deploy";
import { z } from "zod";
import { LIMITS } from "./rules.ts";

/**
 * 门户模块的契约形状（规格 apps-portal.md「形状定义」；设计 P2「契约」，2026-12-06 W2-P2-BE）。
 * 全部采用 z.strictObject，键不多不少，多一个键由框架回 400 invalid_request（AP-02）。
 */

const uuid = z.string().uuid();
const datetime = z.iso.datetime();
const datetimeOrEmpty = z.union([datetime, z.literal("")]);
const commitOrEmpty = z.union([z.literal(""), z.string().regex(/^[0-9a-f]{40}$/)]);

export const entryModeSchema = z.enum(["subpath", "external"]);

/** AppEntryConfig 恰好七个键（AP-01、AP-02）。 */
export const appEntryConfigSchema = z.strictObject({
  entryMode: entryModeSchema,
  subpath: z.string().max(LIMITS.subpathMax),
  externalUrl: z.string().max(LIMITS.externalUrlMax),
  icon: z.string().max(LIMITS.iconMax),
  description: z.string().max(LIMITS.descriptionMax),
  published: z.boolean(),
  sortOrder: z.number().int().min(LIMITS.sortOrderMin).max(LIMITS.sortOrderMax),
});
export type AppEntryConfig = z.output<typeof appEntryConfigSchema>;

/** PortalApp 恰好十二个键（规格「形状定义」）。 */
export const portalAppSchema = z.strictObject({
  projectId: uuid,
  slug: z.string(),
  displayName: z.string(),
  avatar: z.string(),
  icon: z.string(),
  description: z.string(),
  entryUrl: z.string(),
  entryMode: entryModeSchema,
  health: healthSchema,
  runningVersion: z.string(),
  deployedAt: datetimeOrEmpty,
  role: z.enum(["user", "admin"]),
});
export type PortalApp = z.output<typeof portalAppSchema>;

/** AuthoritySnapshot 恰好七个键（规格「形状定义」）。 */
export const authoritySnapshotSchema = z.strictObject({
  serverId: uuid,
  serverName: z.string(),
  health: healthSchema,
  runningVersion: z.string(),
  deployedCommit: commitOrEmpty,
  deployedAt: datetimeOrEmpty,
  healthCheckedAt: datetimeOrEmpty,
});
export type AuthoritySnapshot = z.output<typeof authoritySnapshotSchema>;

/** ProdAdminApp 十二个键（11 必填 + 向后兼容可选 directUserCount，2026-12-10 T-0115 设计 2A §5.2）。 */
export const prodAdminAppSchema = z.strictObject({
  projectId: uuid,
  slug: z.string(),
  displayName: z.string(),
  avatar: z.string(),
  deployed: z.boolean(),
  enabledBindingCount: z.number().int().min(0),
  groupCount: z.number().int().min(0),
  directUserCount: z.number().int().min(0).optional(),
  zeroGroupWarning: z.boolean(),
  entry: appEntryConfigSchema,
  authority: authoritySnapshotSchema.nullable(),
  resolvedEntryUrl: z.string(),
});
export type ProdAdminApp = z.output<typeof prodAdminAppSchema>;

// ---- 路径参数与响应包装 ----

export const projectIdParamSchema = z.strictObject({ projectId: uuid });

export const portalAppsResponseSchema = z.strictObject({
  apps: z.array(portalAppSchema),
});

export const prodAdminAppsResponseSchema = z.strictObject({
  apps: z.array(prodAdminAppSchema),
});

export const upsertEntryResponseSchema = z.strictObject({
  entry: appEntryConfigSchema,
  resolvedEntryUrl: z.string(),
});

export const resetEntryResponseSchema = z.strictObject({
  ok: z.literal(true),
});
