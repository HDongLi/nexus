CREATE TABLE "literature_case_feedbacks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"verdict" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"actor_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "literature_case_feedbacks_verdict_check" CHECK ("literature_case_feedbacks"."verdict" in ('valid', 'false_positive'))
);
--> statement-breakpoint
CREATE TABLE "literature_cases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_key" text NOT NULL,
	"title" text NOT NULL,
	"project_id" uuid,
	"host_node" text,
	"primary_source" text NOT NULL,
	"latest_kind" text NOT NULL,
	"severity" text DEFAULT 'info' NOT NULL,
	"entry_count" integer DEFAULT 0 NOT NULL,
	"feedback_item_id" uuid,
	"task_id" uuid,
	"sandbox_id" uuid,
	"session_id" uuid,
	"approval_id" uuid,
	"trace_id" text,
	"feedback_verdict" text,
	"feedback_note" text,
	"feedback_by_id" uuid,
	"feedback_at" timestamp with time zone,
	"opened_at" timestamp with time zone NOT NULL,
	"last_activity_at" timestamp with time zone NOT NULL,
	CONSTRAINT "literature_cases_case_key_unique" UNIQUE("case_key"),
	CONSTRAINT "literature_cases_severity_check" CHECK ("literature_cases"."severity" in ('info', 'warn', 'critical')),
	CONSTRAINT "literature_cases_verdict_check" CHECK ("literature_cases"."feedback_verdict" is null or "literature_cases"."feedback_verdict" in ('valid', 'false_positive'))
);
--> statement-breakpoint
CREATE TABLE "literature_cursors" (
	"consumer" text PRIMARY KEY NOT NULL,
	"last_event_id" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "literature_entries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"event_id" bigint,
	"source" text NOT NULL,
	"external_id" text,
	"event_type" text NOT NULL,
	"causal_layer" text NOT NULL,
	"severity" text DEFAULT 'info' NOT NULL,
	"project_id" uuid,
	"host_node" text,
	"actor_id" uuid,
	"trace_id" text,
	"title" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"redacted" boolean DEFAULT false NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "literature_entries_event_id_unique" UNIQUE("event_id"),
	CONSTRAINT "literature_entries_layer_check" CHECK ("literature_entries"."causal_layer" in ('L1_signal', 'L2_judgment', 'L3_decision', 'L4_outcome'))
);
--> statement-breakpoint
CREATE TABLE "literature_source_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"name" text NOT NULL,
	"default_project_id" uuid,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"rate_limit_per_minute" integer,
	"daily_limit" integer,
	"minute_window" text DEFAULT '' NOT NULL,
	"minute_count" integer DEFAULT 0 NOT NULL,
	"daily_window" text DEFAULT '' NOT NULL,
	"daily_count" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "literature_source_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "literature_tokens_rate_minute_check" CHECK ("literature_source_tokens"."rate_limit_per_minute" is null or ("literature_source_tokens"."rate_limit_per_minute" >= 1 and "literature_source_tokens"."rate_limit_per_minute" <= 1000)),
	CONSTRAINT "literature_tokens_daily_limit_check" CHECK ("literature_source_tokens"."daily_limit" is null or ("literature_source_tokens"."daily_limit" >= 1 and "literature_source_tokens"."daily_limit" <= 50000)),
	CONSTRAINT "literature_tokens_minute_count_check" CHECK ("literature_source_tokens"."minute_count" >= 0),
	CONSTRAINT "literature_tokens_daily_count_check" CHECK ("literature_source_tokens"."daily_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "stalker_cursors" (
	"consumer" text PRIMARY KEY NOT NULL,
	"last_event_id" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stalker_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"correlation_key" text NOT NULL,
	"parent_item_id" uuid,
	"source_kind" text NOT NULL,
	"title" text NOT NULL,
	"project_id" uuid,
	"feedback_item_id" uuid,
	"task_id" uuid,
	"sandbox_id" uuid,
	"session_id" uuid,
	"sandbox_task_tag" text,
	"submitter_id" uuid,
	"host_node" text,
	"matrix_state" text NOT NULL,
	"status" text NOT NULL,
	"resolution" text,
	"ball_kind" text NOT NULL,
	"ball_target_id" text,
	"ball_label" text NOT NULL,
	"expected_next" jsonb NOT NULL,
	"query_streak" integer DEFAULT 0 NOT NULL,
	"hop_count" integer DEFAULT 0 NOT NULL,
	"max_hops" integer DEFAULT 3 NOT NULL,
	"deadline_at" timestamp with time zone,
	"breached_at" timestamp with time zone,
	"is_terminal" boolean DEFAULT false NOT NULL,
	"last_event_id" bigint,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "stalker_items_correlation_key_unique" UNIQUE("correlation_key"),
	CONSTRAINT "stalker_items_matrix_state_check" CHECK ("stalker_items"."matrix_state" in ('opinion', 'query', 'request', 'directive', 'pledge', 'report', 'declare', 'expired')),
	CONSTRAINT "stalker_items_status_check" CHECK ("stalker_items"."status" in ('open', 'working', 'blocked', 'completed', 'rejected', 'expired')),
	CONSTRAINT "stalker_items_ball_kind_check" CHECK ("stalker_items"."ball_kind" in ('system_admin', 'project_admin', 'project_queue', 'sandbox_session', 'submitter', 'none')),
	CONSTRAINT "stalker_items_query_streak_check" CHECK ("stalker_items"."query_streak" >= 0 and "stalker_items"."query_streak" <= 2),
	CONSTRAINT "stalker_items_hop_count_check" CHECK ("stalker_items"."hop_count" >= 0 and "stalker_items"."hop_count" <= "stalker_items"."max_hops")
);
--> statement-breakpoint
CREATE TABLE "stalker_steps" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"item_id" uuid NOT NULL,
	"project_id" uuid,
	"event_id" bigint,
	"idempotency_key" text NOT NULL,
	"from_state" text,
	"to_state" text NOT NULL,
	"direction" text NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"ball_kind" text NOT NULL,
	"ball_label" text NOT NULL,
	"query_streak" integer NOT NULL,
	"hop_count" integer NOT NULL,
	"summary" text NOT NULL,
	"actor_id" uuid,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "stalker_steps_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "stalker_steps_direction_check" CHECK ("stalker_steps"."direction" in ('up', 'peer', 'down', 'clock'))
);
--> statement-breakpoint
ALTER TABLE "literature_case_feedbacks" ADD CONSTRAINT "literature_case_feedbacks_case_id_literature_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."literature_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "literature_entries" ADD CONSTRAINT "literature_entries_case_id_literature_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."literature_cases"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stalker_steps" ADD CONSTRAINT "stalker_steps_item_id_stalker_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."stalker_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "literature_case_feedbacks_case_idx" ON "literature_case_feedbacks" USING btree ("case_id","id" desc);--> statement-breakpoint
CREATE INDEX "literature_cases_project_activity_idx" ON "literature_cases" USING btree ("project_id","last_activity_at" desc);--> statement-breakpoint
CREATE INDEX "literature_cases_verdict_activity_idx" ON "literature_cases" USING btree ("feedback_verdict","last_activity_at" desc);--> statement-breakpoint
CREATE INDEX "literature_cases_task_idx" ON "literature_cases" USING btree ("task_id") WHERE "literature_cases"."task_id" is not null;--> statement-breakpoint
CREATE INDEX "literature_cases_sandbox_idx" ON "literature_cases" USING btree ("sandbox_id") WHERE "literature_cases"."sandbox_id" is not null;--> statement-breakpoint
CREATE INDEX "literature_cases_session_idx" ON "literature_cases" USING btree ("session_id") WHERE "literature_cases"."session_id" is not null;--> statement-breakpoint
CREATE INDEX "literature_cases_trace_idx" ON "literature_cases" USING btree ("trace_id") WHERE "literature_cases"."trace_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "literature_entries_source_external_unique" ON "literature_entries" USING btree ("source","external_id") WHERE "literature_entries"."external_id" is not null;--> statement-breakpoint
CREATE INDEX "literature_entries_case_seq_idx" ON "literature_entries" USING btree ("case_id","id" asc);--> statement-breakpoint
CREATE INDEX "literature_entries_search_time_idx" ON "literature_entries" USING btree ("occurred_at" desc,"source","event_type");--> statement-breakpoint
CREATE UNIQUE INDEX "literature_tokens_source_name_lower_idx" ON "literature_source_tokens" USING btree ("source",lower("name"));--> statement-breakpoint
CREATE INDEX "stalker_items_active_ball_idx" ON "stalker_items" USING btree ("is_terminal","ball_kind","project_id","updated_at");--> statement-breakpoint
CREATE INDEX "stalker_items_overdue_scan_idx" ON "stalker_items" USING btree ("is_terminal","matrix_state","deadline_at") WHERE "stalker_items"."is_terminal" = false and "stalker_items"."deadline_at" is not null;--> statement-breakpoint
CREATE INDEX "stalker_items_task_id_idx" ON "stalker_items" USING btree ("task_id") WHERE "stalker_items"."task_id" is not null;--> statement-breakpoint
CREATE INDEX "stalker_items_sandbox_id_idx" ON "stalker_items" USING btree ("sandbox_id") WHERE "stalker_items"."sandbox_id" is not null;--> statement-breakpoint
CREATE INDEX "stalker_items_session_id_idx" ON "stalker_items" USING btree ("session_id") WHERE "stalker_items"."session_id" is not null;--> statement-breakpoint
CREATE INDEX "stalker_items_sandbox_tag_idx" ON "stalker_items" USING btree ("project_id","sandbox_task_tag") WHERE "stalker_items"."sandbox_task_tag" is not null and "stalker_items"."is_terminal" = false;--> statement-breakpoint
CREATE INDEX "stalker_steps_item_seq_idx" ON "stalker_steps" USING btree ("item_id","id");--> statement-breakpoint
CREATE INDEX "stalker_steps_markov_idx" ON "stalker_steps" USING btree ("project_id","from_state","to_state") WHERE "stalker_steps"."from_state" is not null;