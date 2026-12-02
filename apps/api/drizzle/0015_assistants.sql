CREATE TABLE "assistants" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"adapter" text NOT NULL,
	"command" jsonb NOT NULL,
	"env" jsonb NOT NULL,
	"env_names" jsonb NOT NULL,
	"model" text NOT NULL,
	"effort" text NOT NULL,
	"resume" boolean NOT NULL,
	"is_default" boolean NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "assistants_adapter_check" CHECK ("assistants"."adapter" in ('ndjson', 'claude-code'))
);
