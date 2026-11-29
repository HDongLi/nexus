CREATE TABLE "queue_tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"text" text NOT NULL,
	"priority" text NOT NULL,
	"pinned_at" timestamp with time zone,
	"status" text NOT NULL,
	"reason" text NOT NULL,
	"created_by_id" uuid,
	"source" text NOT NULL,
	"dedupe_key" text,
	"attempt" integer NOT NULL,
	"sandbox_id" uuid,
	"merge_commit" text,
	"created_at" timestamp with time zone NOT NULL,
	"dispatched_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"dispatch_started_at" timestamp with time zone,
	"dispatch_failures" integer NOT NULL,
	"idle_since" timestamp with time zone,
	"receipt_seq" bigint NOT NULL,
	"conflict_rounds" integer NOT NULL,
	"merge_failures" integer NOT NULL,
	"waiting_seq" integer,
	"dispose_sandbox_id" uuid,
	"disposed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "queue_tasks" ADD CONSTRAINT "queue_tasks_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_tasks" ADD CONSTRAINT "queue_tasks_dispose_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("dispose_sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "queue_tasks_dedupe_unique" ON "queue_tasks" USING btree ("project_id","dedupe_key") WHERE dedupe_key is not null and status in ('queued', 'running', 'waiting');--> statement-breakpoint
CREATE INDEX "queue_tasks_project_status_idx" ON "queue_tasks" USING btree ("project_id","status");