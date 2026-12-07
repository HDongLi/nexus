import { currentUser } from "@nexus/http-kit";
import { z } from "zod";

/**
 * 生产面认证与 OIDC 路由的纯 Zod 形状定义（规格 PA-01..PA-25，设计 P1「契约」，2026-12-06）。
 * 只依赖 @nexus/http-kit 与 zod（铁律 5：生成契约时不起数据库，也不反向依赖工程模块）。
 */

export const FACE_MODES = ["all", "dev", "prod"] as const;
export const faceModeSchema = z.enum(FACE_MODES);
export type FaceMode = z.output<typeof faceModeSchema>;

/** 工程短名正则（同工程规格 P-13；这里自持一份，不反向 import 工程模块）。 */
export const APP_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const APP_SLUG_RULE = "短名只能用小写字母、数字和连字符，以字母或数字开头，最长 64 个字符";

export const authCheckQuery = z.strictObject({
  app: z.string().regex(APP_SLUG_PATTERN, APP_SLUG_RULE).optional(),
});

export const authCheckResponseSchema = z.strictObject({
  user: currentUser,
  role: z.enum(["", "user", "admin"]),
});

export const oidcStatusSchema = z.strictObject({
  enabled: z.boolean(),
  providerName: z.string(),
  faceMode: faceModeSchema,
});

export const oidcSigninQuery = z.strictObject({
  next: z.string().max(512).optional(),
  prompt: z.enum(["login", "select_account"]).optional(),
});

/**
 * IdP 回调可能附带标准扩展查询参数（如 iss、session_state、scope），
 * 因此这里用非严格对象，避免合法 IdP 回调被误拦成 400（设计 P1「回跳参数宽容与安全分离」）。
 */
export const oidcCallbackQuery = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

export const oidcLogoutSchema = z.strictObject({
  ok: z.literal(true),
  endSessionUrl: z.string().url().nullable(),
});

export const oidcLinkViewSchema = z.strictObject({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  username: z.string(),
  displayName: z.string(),
  hasPassword: z.boolean(),
  isAdmin: z.boolean(),
  issuer: z.string(),
  subject: z.string(),
  lastLoginAt: z.iso.datetime(),
});

export const oidcLinksListSchema = z.strictObject({
  links: z.array(oidcLinkViewSchema),
});

export const absorbRequestSchema = z.strictObject({
  sourceUserId: z.string().uuid(),
  targetUserId: z.string().uuid(),
});

export const absorbResultSchema = z.strictObject({
  ok: z.literal(true),
  targetUserId: z.string().uuid(),
  movedGroupsCount: z.number().int().min(0),
});

export type OidcStatusView = z.output<typeof oidcStatusSchema>;
export type AuthCheckView = z.output<typeof authCheckResponseSchema>;
export type OidcLogoutView = z.output<typeof oidcLogoutSchema>;
export type OidcLinkView = z.output<typeof oidcLinkViewSchema>;
export type AbsorbResultView = z.output<typeof absorbResultSchema>;
