import type { z } from "zod";
import type {
  bridgeFeedbackStatusSchema,
  bridgeFeedbackTypeSchema,
  publicReplyPostM2mSchema,
} from "./schemas.ts";

export type BridgeFeedbackType = z.output<typeof bridgeFeedbackTypeSchema>;
export type BridgeFeedbackStatus = z.output<typeof bridgeFeedbackStatusSchema>;
export type PublicReplyPostM2m = z.output<typeof publicReplyPostM2mSchema>;
export type { RosterItemM2m } from "./schemas.ts";
export type OutboxKind =
  | "roster_sync"
  | "feedback_submit"
  | "feedback_reply"
  | "feedback_update"
  | "ai_gateway_telemetry";
