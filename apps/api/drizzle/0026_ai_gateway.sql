CREATE TABLE "ai_gateway_apps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"app_slug" text NOT NULL,
	"display_name" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"quota_daily" bigint,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ai_gateway_apps_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "ai_gateway_apps_quota_daily_check" CHECK ("ai_gateway_apps"."quota_daily" is null or "ai_gateway_apps"."quota_daily" > 0)
);
--> statement-breakpoint
CREATE TABLE "ai_gateway_config" (
	"id" smallint PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"default_provider_id" uuid,
	"default_capability" text NOT NULL,
	"strict_models" boolean NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ai_gateway_config_id_check" CHECK ("ai_gateway_config"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "ai_gateway_providers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"base_url" text NOT NULL,
	"api_key_env_var" text NOT NULL,
	"supports_stream_usage" boolean NOT NULL,
	"models" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_gateway_routes" (
	"capability" text PRIMARY KEY NOT NULL,
	"provider_id" uuid,
	"model" text NOT NULL,
	"params" jsonb NOT NULL,
	"note" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_gateway_usage_records" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ai_gateway_usage_records_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"occurred_at" timestamp with time zone NOT NULL,
	"usage_day" text NOT NULL,
	"app_slug" text NOT NULL,
	"path" text NOT NULL,
	"capability" text NOT NULL,
	"model" text NOT NULL,
	"provider_slug" text NOT NULL,
	"stream" boolean NOT NULL,
	"status" integer NOT NULL,
	"latency_ms" integer NOT NULL,
	"prompt_tokens" integer NOT NULL,
	"completion_tokens" integer NOT NULL,
	"total_tokens" integer NOT NULL,
	"usage_source" text NOT NULL,
	"note" text NOT NULL,
	"request_id" text NOT NULL,
	CONSTRAINT "ai_gateway_usage_latency_check" CHECK ("ai_gateway_usage_records"."latency_ms" >= 0),
	CONSTRAINT "ai_gateway_usage_prompt_tokens_check" CHECK ("ai_gateway_usage_records"."prompt_tokens" >= 0),
	CONSTRAINT "ai_gateway_usage_completion_tokens_check" CHECK ("ai_gateway_usage_records"."completion_tokens" >= 0),
	CONSTRAINT "ai_gateway_usage_total_tokens_check" CHECK ("ai_gateway_usage_records"."total_tokens" >= 0),
	CONSTRAINT "ai_gateway_usage_source_check" CHECK ("ai_gateway_usage_records"."usage_source" in ('upstream_body', 'upstream_stream', 'unavailable'))
);
--> statement-breakpoint
ALTER TABLE "ai_gateway_config" ADD CONSTRAINT "ai_gateway_config_default_provider_id_ai_gateway_providers_id_fk" FOREIGN KEY ("default_provider_id") REFERENCES "public"."ai_gateway_providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_gateway_routes" ADD CONSTRAINT "ai_gateway_routes_provider_id_ai_gateway_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."ai_gateway_providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_gateway_apps_slug_lower_idx" ON "ai_gateway_apps" USING btree (lower("app_slug"));--> statement-breakpoint
CREATE UNIQUE INDEX "ai_gateway_providers_slug_lower_idx" ON "ai_gateway_providers" USING btree (lower("slug"));--> statement-breakpoint
CREATE INDEX "ai_gateway_routes_provider_id_idx" ON "ai_gateway_routes" USING btree ("provider_id");--> statement-breakpoint
CREATE INDEX "ai_gateway_usage_occurred_at_idx" ON "ai_gateway_usage_records" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "ai_gateway_usage_app_day_idx" ON "ai_gateway_usage_records" USING btree ("app_slug","usage_day");--> statement-breakpoint
CREATE INDEX "ai_gateway_usage_day_app_idx" ON "ai_gateway_usage_records" USING btree ("usage_day","app_slug");