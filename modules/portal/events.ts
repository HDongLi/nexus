import { z } from "zod";
import { entryModeSchema } from "./schemas.ts";

/**
 * 门户模块审计事件（规格 AP-10；设计 P2「事件」，2026-12-06 W2-P2-BE）。
 * source 恒为 "portal"，subject 为工程编号 projectId，与表写入同事务提交；
 * payload 经 strictObject 守门，绝不带服务器路径、连接信息或外部链接原文。
 */

export const PORTAL_ENTRY_UPDATED = "portal.entry.updated" as const;

const uuid = z.string().uuid();

export const portalEntryUpdatedPayload = z.strictObject({
  projectId: uuid,
  actorId: uuid,
  entryMode: entryModeSchema,
  published: z.boolean(),
  reset: z.boolean(),
});

export type PortalEntryUpdatedPayload = z.output<typeof portalEntryUpdatedPayload>;

export const payloadSchemas: Record<string, z.ZodType> = {
  [PORTAL_ENTRY_UPDATED]: portalEntryUpdatedPayload,
};
