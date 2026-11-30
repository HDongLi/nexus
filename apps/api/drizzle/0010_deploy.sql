CREATE TABLE "deploy_bindings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"auto_release" boolean DEFAULT false NOT NULL,
	"deployed_commit" text DEFAULT '' NOT NULL,
	"deployed_at" timestamp with time zone,
	"ahead" boolean DEFAULT false NOT NULL,
	"health" text DEFAULT 'not_deployed' NOT NULL,
	"health_checked_at" timestamp with time zone,
	"last_healthy_at" timestamp with time zone,
	"running_version" text DEFAULT '' NOT NULL,
	"last_release_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"unhealthy_rounds" integer DEFAULT 0 NOT NULL,
	"auto_commit" text DEFAULT '' NOT NULL,
	"auto_blocked_commit" text DEFAULT '' NOT NULL,
	"unit_digest" text DEFAULT '' NOT NULL,
	"deployed_declaration" jsonb,
	CONSTRAINT "deploy_bindings_health_check" CHECK ("deploy_bindings"."health" in ('not_deployed', 'disabled', 'unreachable', 'stopped', 'unhealthy', 'healthy', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "deploy_release_logs" (
	"release_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"text" text NOT NULL,
	CONSTRAINT "deploy_release_logs_release_id_seq_pk" PRIMARY KEY("release_id","seq")
);
--> statement-breakpoint
CREATE TABLE "deploy_releases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"server_name" text NOT NULL,
	"binding_id" uuid,
	"occupied_binding_id" uuid,
	"commit" text NOT NULL,
	"trigger" text NOT NULL,
	"status" text NOT NULL,
	"step" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"switched_back" boolean DEFAULT false NOT NULL,
	"created_by_id" uuid,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"steps" jsonb NOT NULL,
	"pending_migrations" jsonb,
	CONSTRAINT "deploy_releases_commit_check" CHECK ("deploy_releases"."commit" ~ '^[0-9a-f]{40}$'),
	CONSTRAINT "deploy_releases_trigger_check" CHECK ("deploy_releases"."trigger" in ('person', 'auto', 'rollback')),
	CONSTRAINT "deploy_releases_status_check" CHECK ("deploy_releases"."status" in ('running', 'succeeded', 'failed', 'interrupted'))
);
--> statement-breakpoint
ALTER TABLE "deploy_bindings" ADD CONSTRAINT "deploy_bindings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deploy_bindings" ADD CONSTRAINT "deploy_bindings_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deploy_release_logs" ADD CONSTRAINT "deploy_release_logs_release_id_deploy_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."deploy_releases"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deploy_releases" ADD CONSTRAINT "deploy_releases_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deploy_releases" ADD CONSTRAINT "deploy_releases_binding_id_deploy_bindings_id_fk" FOREIGN KEY ("binding_id") REFERENCES "public"."deploy_bindings"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deploy_releases" ADD CONSTRAINT "deploy_releases_occupied_binding_id_deploy_bindings_id_fk" FOREIGN KEY ("occupied_binding_id") REFERENCES "public"."deploy_bindings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "deploy_bindings_pair_unique" ON "deploy_bindings" USING btree ("project_id","server_id");--> statement-breakpoint
CREATE UNIQUE INDEX "deploy_releases_one_per_project" ON "deploy_releases" USING btree ("project_id") WHERE "deploy_releases"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "deploy_releases_one_per_server" ON "deploy_releases" USING btree ("server_id") WHERE "deploy_releases"."status" = 'running';--> statement-breakpoint
CREATE INDEX "deploy_releases_history_idx" ON "deploy_releases" USING btree ("started_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX "deploy_releases_binding_idx" ON "deploy_releases" USING btree ("binding_id","started_at" desc);