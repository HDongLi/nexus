CREATE TABLE "app_task_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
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
	CONSTRAINT "app_task_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "app_task_tokens_rate_minute_check" CHECK ("app_task_tokens"."rate_limit_per_minute" is null or ("app_task_tokens"."rate_limit_per_minute" >= 1 and "app_task_tokens"."rate_limit_per_minute" <= 1000)),
	CONSTRAINT "app_task_tokens_daily_limit_check" CHECK ("app_task_tokens"."daily_limit" is null or ("app_task_tokens"."daily_limit" >= 1 and "app_task_tokens"."daily_limit" <= 10000)),
	CONSTRAINT "app_task_tokens_minute_count_check" CHECK ("app_task_tokens"."minute_count" >= 0),
	CONSTRAINT "app_task_tokens_daily_count_check" CHECK ("app_task_tokens"."daily_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app_task_tokens" ADD CONSTRAINT "app_task_tokens_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "app_task_tokens_project_name_lower_idx" ON "app_task_tokens" USING btree ("project_id",lower("name"));--> statement-breakpoint
CREATE INDEX "app_task_tokens_project_created_idx" ON "app_task_tokens" USING btree ("project_id","created_at" desc);