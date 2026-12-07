import { z } from "zod";
import { previewPhaseSchema, previewStopReasonSchema, previewTargetKindSchema } from "./schemas.ts";

/**
 * 服务端预览中继模块的四类审计事件（PR-17，设计 D2，2026-12-07）。
 * source 固定 "preview-relay"，subject 为 projectId；payload 全部为 strictObject，绝不含 port、pid、路径或日志正文。
 */

export const PREVIEW_RELAY_SOURCE = "preview-relay" as const;

export const INSTANCE_STARTING = "preview-relay.instance.starting" as const;
export const INSTANCE_STARTED = "preview-relay.instance.started" as const;
export const INSTANCE_STOPPED = "preview-relay.instance.stopped" as const;
export const INSTANCE_FAILED = "preview-relay.instance.failed" as const;

export type PreviewRelayEventType =
  | typeof INSTANCE_STARTING
  | typeof INSTANCE_STARTED
  | typeof INSTANCE_STOPPED
  | typeof INSTANCE_FAILED;

const uuid = z.uuid();

export const nonEmptyStopReasonSchema = previewStopReasonSchema.exclude([""]);
export type ActiveStopReason = z.output<typeof nonEmptyStopReasonSchema>;

export const instanceStartingPayload = z.strictObject({
  projectId: uuid,
  slug: z.string(),
  targetKind: previewTargetKindSchema,
  sandboxId: uuid.nullable(),
  targetRef: z.string(),
  commit: z.string(),
  actorId: uuid,
  cause: z.enum(["start", "restart"]),
});

export const instanceStartedPayload = z.strictObject({
  projectId: uuid,
  slug: z.string(),
  targetKind: previewTargetKindSchema,
  sandboxId: uuid.nullable(),
  commit: z.string(),
  durationMs: z.number().int().min(0),
  actorId: uuid,
});

export const instanceStoppedPayload = z.strictObject({
  projectId: uuid,
  slug: z.string(),
  reason: nonEmptyStopReasonSchema,
  actorId: uuid.optional(),
});

export const instanceFailedPayload = z.strictObject({
  projectId: uuid,
  slug: z.string(),
  phase: previewPhaseSchema,
  reason: z.string().min(1),
  actorId: uuid.optional(),
});

export type InstanceStartingPayload = z.output<typeof instanceStartingPayload>;
export type InstanceStartedPayload = z.output<typeof instanceStartedPayload>;
export type InstanceStoppedPayload = z.output<typeof instanceStoppedPayload>;
export type InstanceFailedPayload = z.output<typeof instanceFailedPayload>;

export const previewRelayEventPayloads = {
  [INSTANCE_STARTING]: instanceStartingPayload,
  [INSTANCE_STARTED]: instanceStartedPayload,
  [INSTANCE_STOPPED]: instanceStoppedPayload,
  [INSTANCE_FAILED]: instanceFailedPayload,
} as const;

export type PreviewRelayPayloadMap = {
  [INSTANCE_STARTING]: InstanceStartingPayload;
  [INSTANCE_STARTED]: InstanceStartedPayload;
  [INSTANCE_STOPPED]: InstanceStoppedPayload;
  [INSTANCE_FAILED]: InstanceFailedPayload;
};

/** 发出事件前严格校验载荷形状，挡住任何表外字段或意外路径泄露（PR-04、PR-17）。 */
export function parseEventPayload<T extends PreviewRelayEventType>(
  type: T,
  payload: unknown,
): PreviewRelayPayloadMap[T] {
  return previewRelayEventPayloads[type].parse(payload) as PreviewRelayPayloadMap[T];
}
