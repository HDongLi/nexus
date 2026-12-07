import { z } from "zod";
import { capabilitySchema } from "./schemas.ts";

/**
 * 应用侧数据面 Zod 形状（设计 P5「核心 Zod 形状」，GW-32、GW-33、GW-35，2026-12-06）。
 * 中继请求体采用 z.looseObject，保留 OpenAI 与厂商全部扩展字段（messages/tools/response_format/input 等）。
 */

export const capabilitiesSchema = z.strictObject({
  app: z.string(),
  enabled: z.boolean(),
  capabilities: z.array(capabilitySchema),
  models: z.record(z.string(), z.string()),
  defaultCapability: capabilitySchema,
  strictModels: z.boolean(),
});

export const relayModelsSchema = z.strictObject({
  object: z.literal("list"),
  data: z.array(
    z.looseObject({
      id: z.string(),
      object: z.string(),
      owned_by: z.string().optional(),
    }),
  ),
});

export const relayBodySchema = z.looseObject({
  model: z.string().optional(),
  stream: z.boolean().optional(),
});

export type CapabilitiesShape = z.output<typeof capabilitiesSchema>;
export type RelayModelsShape = z.output<typeof relayModelsSchema>;
export type RelayBodyInput = z.output<typeof relayBodySchema>;
