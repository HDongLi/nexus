import { z } from "zod";

/**
 * 异地容灾扩展五类审计事件与严格 payload 校验器（规格 DR-04、DR-18；设计 P6 §2.6）。
 * 发出前经 parseEventPayload 严检，多一个键当场抛错，杜绝密钥、URL、路径或原始 stderr 落入事件表。
 */

export const DR_EXTENSION_EVENT_SOURCE = "dr-extension" as const;

export const DR_RUN_STARTED = "dr-extension.run.started" as const;
export const DR_RUN_SUCCEEDED = "dr-extension.run.succeeded" as const;
export const DR_RUN_PARTIAL = "dr-extension.run.partial" as const;
export const DR_RUN_FAILED = "dr-extension.run.failed" as const;
export const DR_RUN_INTERRUPTED = "dr-extension.run.interrupted" as const;

export const DR_EVENT_TYPES = [
  DR_RUN_STARTED,
  DR_RUN_SUCCEEDED,
  DR_RUN_PARTIAL,
  DR_RUN_FAILED,
  DR_RUN_INTERRUPTED,
] as const;

export type DrEventType = (typeof DR_EVENT_TYPES)[number];

const uuid = z.uuid();
const nonNegativeInt = z.number().int().min(0);

const runBase = {
  runId: uuid,
  trigger: z.literal("manual"),
  provider: z.string().min(1),
};

export const drRunStartedPayload = z.strictObject({
  ...runBase,
  force: z.boolean(),
  projectId: uuid.nullable(),
  actorId: uuid.nullable(),
});

export const drRunSucceededPayload = z.strictObject({
  ...runBase,
  succeededCount: nonNegativeInt,
  skippedCount: nonNegativeInt,
  totalBytes: nonNegativeInt,
  uploadedBytes: nonNegativeInt,
});

export const drRunPartialPayload = z.strictObject({
  ...runBase,
  succeededCount: nonNegativeInt,
  failedCount: nonNegativeInt,
  skippedCount: nonNegativeInt,
  totalBytes: nonNegativeInt,
  uploadedBytes: nonNegativeInt,
});

export const drRunFailedPayload = z.strictObject({
  ...runBase,
  failedCount: nonNegativeInt,
  skippedCount: nonNegativeInt,
});

export const drRunInterruptedPayload = z.strictObject(runBase);

export const drPayloadSchemas: Record<DrEventType, z.ZodType> = {
  [DR_RUN_STARTED]: drRunStartedPayload,
  [DR_RUN_SUCCEEDED]: drRunSucceededPayload,
  [DR_RUN_PARTIAL]: drRunPartialPayload,
  [DR_RUN_FAILED]: drRunFailedPayload,
  [DR_RUN_INTERRUPTED]: drRunInterruptedPayload,
};

export function parseEventPayload(type: DrEventType, payload: unknown): unknown {
  return drPayloadSchemas[type].parse(payload);
}

export type DrRunStartedPayload = z.output<typeof drRunStartedPayload>;
export type DrRunSucceededPayload = z.output<typeof drRunSucceededPayload>;
export type DrRunPartialPayload = z.output<typeof drRunPartialPayload>;
export type DrRunFailedPayload = z.output<typeof drRunFailedPayload>;
export type DrRunInterruptedPayload = z.output<typeof drRunInterruptedPayload>;
