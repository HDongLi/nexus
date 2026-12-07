CREATE TABLE "preview_instances" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'stopped' NOT NULL,
	"phase" text DEFAULT 'idle' NOT NULL,
	"target_kind" text DEFAULT 'branch' NOT NULL,
	"sandbox_id" uuid,
	"target_ref" text DEFAULT 'main' NOT NULL,
	"running_commit" text DEFAULT '' NOT NULL,
	"latest_commit" text DEFAULT '' NOT NULL,
	"port" integer,
	"started_by_id" uuid,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"last_active_at" timestamp with time zone,
	"failure_reason" text DEFAULT '' NOT NULL,
	"stop_reason" text DEFAULT '' NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "preview_instances_status_check" CHECK ("preview_instances"."status" in ('stopped', 'starting', 'running', 'stopping', 'failed')),
	CONSTRAINT "preview_instances_phase_check" CHECK ("preview_instances"."phase" in ('idle', 'extracting', 'building', 'booting', 'healthy', 'stopping')),
	CONSTRAINT "preview_instances_target_kind_check" CHECK ("preview_instances"."target_kind" in ('branch', 'sandbox')),
	CONSTRAINT "preview_instances_port_range_check" CHECK ("preview_instances"."port" is null or ("preview_instances"."port" >= 1024 and "preview_instances"."port" <= 65535))
);
--> statement-breakpoint
ALTER TABLE "preview_instances" ADD CONSTRAINT "preview_instances_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "preview_instances_port_unique" ON "preview_instances" USING btree ("port") WHERE "preview_instances"."port" is not null;--> statement-breakpoint
CREATE INDEX "preview_instances_status_active_idx" ON "preview_instances" USING btree ("status","last_active_at");