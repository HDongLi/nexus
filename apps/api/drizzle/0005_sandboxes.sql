CREATE TABLE "sandboxes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"task" text NOT NULL,
	"branch" text NOT NULL,
	"session_id" uuid NOT NULL,
	"base_commit" text NOT NULL,
	"merge_commit" text,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"merged_at" timestamp with time zone,
	"discarded_at" timestamp with time zone,
	"last_conflict_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "sandboxes_project_task_unique" ON "sandboxes" USING btree ("project_id","task") WHERE discarded_at is null;--> statement-breakpoint
CREATE INDEX "sandboxes_project_id_idx" ON "sandboxes" USING btree ("project_id");