CREATE TABLE "backup_artifacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"binding_id" uuid,
	"project_id" uuid,
	"server_id" uuid,
	"target_kind" text NOT NULL,
	"declared_path" text NOT NULL,
	"file_name" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"status" text DEFAULT 'retained' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"pruned_at" timestamp with time zone,
	CONSTRAINT "backup_artifacts_kind_check" CHECK ("backup_artifacts"."target_kind" in ('db', 'file', 'dir', 'registry')),
	CONSTRAINT "backup_artifacts_status_check" CHECK ("backup_artifacts"."status" in ('retained', 'pruned'))
);
--> statement-breakpoint
CREATE TABLE "backup_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"binding_id" uuid,
	"project_id" uuid,
	"server_id" uuid,
	"target_kind" text NOT NULL,
	"declared_path" text NOT NULL,
	"status" text NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"artifact_id" uuid,
	"reason" text DEFAULT '' NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	CONSTRAINT "backup_items_kind_check" CHECK ("backup_items"."target_kind" in ('db', 'file', 'dir', 'registry')),
	CONSTRAINT "backup_items_status_check" CHECK ("backup_items"."status" in ('succeeded', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "backup_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"trigger" text NOT NULL,
	"scope" text NOT NULL,
	"status" text NOT NULL,
	"created_by_id" uuid,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"succeeded_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"skipped_count" integer DEFAULT 0 NOT NULL,
	"total_bytes" bigint DEFAULT 0 NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	CONSTRAINT "backup_runs_trigger_check" CHECK ("backup_runs"."trigger" in ('manual', 'scheduled')),
	CONSTRAINT "backup_runs_scope_check" CHECK ("backup_runs"."scope" in ('all', 'projects', 'registry')),
	CONSTRAINT "backup_runs_status_check" CHECK ("backup_runs"."status" in ('running', 'succeeded', 'partial', 'failed', 'interrupted'))
);
--> statement-breakpoint
ALTER TABLE "backup_artifacts" ADD CONSTRAINT "backup_artifacts_run_id_backup_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."backup_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_items" ADD CONSTRAINT "backup_items_run_id_backup_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."backup_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backup_artifacts_binding_retained_idx" ON "backup_artifacts" USING btree ("binding_id","created_at" desc) WHERE "backup_artifacts"."status" = 'retained';--> statement-breakpoint
CREATE INDEX "backup_artifacts_created_at_idx" ON "backup_artifacts" USING btree ("created_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX "backup_items_run_id_idx" ON "backup_items" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "backup_items_binding_failed_idx" ON "backup_items" USING btree ("binding_id","finished_at" desc) WHERE "backup_items"."status" = 'failed';--> statement-breakpoint
CREATE UNIQUE INDEX "backup_runs_one_running" ON "backup_runs" USING btree ((1)) WHERE "backup_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "backup_runs_started_at_idx" ON "backup_runs" USING btree ("started_at" desc,"id" desc);