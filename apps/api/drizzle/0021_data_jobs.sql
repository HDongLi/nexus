CREATE TABLE "data_job_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"filename" text NOT NULL,
	"declared_bytes" bigint DEFAULT 0 NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"last_active_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "data_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"filename" text NOT NULL,
	"status" text NOT NULL,
	"size" bigint DEFAULT 0 NOT NULL,
	"declared_bytes" bigint DEFAULT 0 NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"params" jsonb,
	"created_by_id" uuid,
	"last_actor_id" uuid,
	"attempt" integer DEFAULT 1 NOT NULL,
	"server_id" uuid,
	"server_name" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "data_jobs_kind_check" CHECK ("data_jobs"."kind" in ('ingest', 'export')),
	CONSTRAINT "data_jobs_status_check" CHECK ("data_jobs"."status" in ('receiving', 'queued', 'running', 'done', 'failed', 'canceled')),
	CONSTRAINT "data_jobs_attempt_check" CHECK ("data_jobs"."attempt" >= 1)
);
--> statement-breakpoint
CREATE INDEX "data_job_sessions_last_active_idx" ON "data_job_sessions" USING btree ("last_active_at");--> statement-breakpoint
CREATE UNIQUE INDEX "data_jobs_seq_unique" ON "data_jobs" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "data_jobs_status_seq_idx" ON "data_jobs" USING btree ("status","seq");--> statement-breakpoint
CREATE INDEX "data_jobs_project_seq_idx" ON "data_jobs" USING btree ("project_id","seq");