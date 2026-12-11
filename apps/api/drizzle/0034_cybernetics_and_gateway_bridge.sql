CREATE TABLE "cybernetics_approvals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_key" text NOT NULL,
	"rule_id" text NOT NULL,
	"rule_version" integer NOT NULL,
	"action_kind" text NOT NULL,
	"target_node" text NOT NULL,
	"capability" text,
	"project_id" uuid,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"actor_id" uuid,
	"decision_note" text,
	"fail_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"applied_result" jsonb,
	"executing_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cybernetics_approvals_status_check" CHECK ("cybernetics_approvals"."status" in ('pending', 'executing', 'approved', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "cybernetics_cooldowns" (
	"fingerprint" text PRIMARY KEY NOT NULL,
	"rule_id" text NOT NULL,
	"last_triggered_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cybernetics_cursors" (
	"consumer" text PRIMARY KEY NOT NULL,
	"last_event_id" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cybernetics_evaluations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"event_id" bigint,
	"case_key" text NOT NULL,
	"project_id" uuid,
	"host_node" text,
	"rule_id" text NOT NULL,
	"rule_version" integer NOT NULL,
	"causal_hop" integer DEFAULT 1 NOT NULL,
	"fingerprint" text NOT NULL,
	"verdict" text NOT NULL,
	"detail" text NOT NULL,
	"task_id" uuid,
	"approval_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cybernetics_evaluations_verdict_check" CHECK ("cybernetics_evaluations"."verdict" in ('auto_executed', 'approval_created', 'alert_only', 'breaker_cooldown', 'breaker_hop_limit', 'breaker_in_flight', 'skipped_disabled'))
);
--> statement-breakpoint
CREATE TABLE "cybernetics_rule_versions" (
	"rule_id" text NOT NULL,
	"version" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"actor_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cybernetics_rule_versions_pk" PRIMARY KEY("rule_id","version")
);
--> statement-breakpoint
CREATE TABLE "cybernetics_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"trigger_kind" text NOT NULL,
	"action_kind" text NOT NULL,
	"require_approval" boolean DEFAULT false NOT NULL,
	"cooldown_seconds" integer DEFAULT 1800 NOT NULL,
	"max_hops" integer DEFAULT 3 NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cybernetics_rules_action_check" CHECK ("cybernetics_rules"."action_kind" in ('alert_only', 'enqueue_project_diagnosis', 'upsert_ai_gateway_route')),
	CONSTRAINT "cybernetics_rules_gateway_approval_mandatory" CHECK ("cybernetics_rules"."action_kind" <> 'upsert_ai_gateway_route' or "cybernetics_rules"."require_approval" = true),
	CONSTRAINT "cybernetics_rules_cooldown_check" CHECK ("cybernetics_rules"."cooldown_seconds" >= 0 and "cybernetics_rules"."cooldown_seconds" <= 86400),
	CONSTRAINT "cybernetics_rules_max_hops_check" CHECK ("cybernetics_rules"."max_hops" >= 1 and "cybernetics_rules"."max_hops" <= 3),
	CONSTRAINT "cybernetics_rules_version_check" CHECK ("cybernetics_rules"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "face_bridge_gateway_snapshots" (
	"node_id" text PRIMARY KEY NOT NULL,
	"overall_health" text NOT NULL,
	"ok_providers" integer DEFAULT 0 NOT NULL,
	"total_providers" integer DEFAULT 0 NOT NULL,
	"default_capability" text DEFAULT 'text' NOT NULL,
	"strict_models" boolean DEFAULT false NOT NULL,
	"providers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"routes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"synced_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "face_bridge_outbox" DROP CONSTRAINT "face_bridge_outbox_kind_check";--> statement-breakpoint
ALTER TABLE "cybernetics_rule_versions" ADD CONSTRAINT "cybernetics_rule_versions_rule_id_cybernetics_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."cybernetics_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cybernetics_approvals_gateway_inflight_unique" ON "cybernetics_approvals" USING btree ("target_node","capability") WHERE "cybernetics_approvals"."status" in ('pending', 'executing') and "cybernetics_approvals"."action_kind" = 'upsert_ai_gateway_route' and "cybernetics_approvals"."capability" is not null;--> statement-breakpoint
CREATE INDEX "cybernetics_approvals_status_created_idx" ON "cybernetics_approvals" USING btree ("status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "cybernetics_cooldowns_expires_idx" ON "cybernetics_cooldowns" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "cybernetics_evaluations_created_idx" ON "cybernetics_evaluations" USING btree ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "cybernetics_evaluations_project_verdict_idx" ON "cybernetics_evaluations" USING btree ("project_id","verdict","created_at" DESC NULLS LAST) WHERE "cybernetics_evaluations"."project_id" is not null and "cybernetics_evaluations"."task_id" is not null;--> statement-breakpoint
ALTER TABLE "face_bridge_outbox" ADD CONSTRAINT "face_bridge_outbox_kind_check" CHECK ("face_bridge_outbox"."kind" in ('roster_sync', 'feedback_submit', 'feedback_reply', 'feedback_update', 'ai_gateway_telemetry'));