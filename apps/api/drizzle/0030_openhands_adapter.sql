ALTER TABLE "assistants" DROP CONSTRAINT "assistants_adapter_check";--> statement-breakpoint
ALTER TABLE "queue_tasks" ADD COLUMN "source_session_id" uuid;--> statement-breakpoint
ALTER TABLE "assistants" ADD COLUMN "skills" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "assistants" ADD COLUMN "mcp_servers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "source_session_id" uuid;--> statement-breakpoint
ALTER TABLE "assistants" ADD CONSTRAINT "assistants_adapter_check" CHECK ("assistants"."adapter" in ('ndjson', 'claude-code', 'openhands'));