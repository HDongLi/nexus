CREATE TABLE "dr_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"target_fingerprint" text NOT NULL,
	"artifact_id" uuid NOT NULL,
	"binding_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"declared_path" text NOT NULL,
	"file_name" text NOT NULL,
	"object_key" text NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"sha256" text NOT NULL,
	"status" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	CONSTRAINT "dr_items_kind_check" CHECK ("dr_items"."target_kind" in ('db', 'file', 'dir')),
	CONSTRAINT "dr_items_status_check" CHECK ("dr_items"."status" in ('succeeded', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "dr_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"provider" text NOT NULL,
	"target_fingerprint" text NOT NULL,
	"status" text NOT NULL,
	"force" boolean DEFAULT false NOT NULL,
	"project_id" uuid,
	"created_by_id" uuid,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"total_items" integer DEFAULT 0 NOT NULL,
	"completed_items" integer DEFAULT 0 NOT NULL,
	"succeeded_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"skipped_count" integer DEFAULT 0 NOT NULL,
	"total_bytes" bigint DEFAULT 0 NOT NULL,
	"uploaded_bytes" bigint DEFAULT 0 NOT NULL,
	"current_label" text DEFAULT '' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	CONSTRAINT "dr_runs_trigger_check" CHECK ("dr_runs"."trigger" = 'manual'),
	CONSTRAINT "dr_runs_status_check" CHECK ("dr_runs"."status" in ('running', 'succeeded', 'partial', 'failed', 'interrupted')),
	CONSTRAINT "dr_runs_counts_check" CHECK ("dr_runs"."total_items" >= 0 and "dr_runs"."completed_items" >= 0),
	CONSTRAINT "dr_runs_bytes_check" CHECK ("dr_runs"."total_bytes" >= 0 and "dr_runs"."uploaded_bytes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "dr_items" ADD CONSTRAINT "dr_items_run_id_dr_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."dr_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dr_items_run_id_idx" ON "dr_items" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "dr_items_target_artifact_ok_idx" ON "dr_items" USING btree ("target_fingerprint","artifact_id","sha256") WHERE "dr_items"."status" = 'succeeded';--> statement-breakpoint
CREATE INDEX "dr_items_target_retention_idx" ON "dr_items" USING btree ("target_fingerprint","binding_id","declared_path","finished_at" desc) WHERE "dr_items"."status" = 'succeeded';--> statement-breakpoint
CREATE UNIQUE INDEX "dr_runs_one_running" ON "dr_runs" USING btree ((1)) WHERE "dr_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "dr_runs_started_at_idx" ON "dr_runs" USING btree ("started_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX "dr_runs_target_status_idx" ON "dr_runs" USING btree ("target_fingerprint","status","finished_at" desc);