CREATE TABLE "portal_app_entries" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"entry_mode" text DEFAULT 'subpath' NOT NULL,
	"subpath" text DEFAULT '' NOT NULL,
	"effective_subpath" text,
	"external_url" text DEFAULT '' NOT NULL,
	"icon" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"published" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "portal_app_entries_mode_check" CHECK ("portal_app_entries"."entry_mode" in ('subpath', 'external'))
);
--> statement-breakpoint
ALTER TABLE "portal_app_entries" ADD CONSTRAINT "portal_app_entries_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "portal_app_entries_subpath_unique" ON "portal_app_entries" USING btree ("effective_subpath") WHERE "portal_app_entries"."effective_subpath" is not null;