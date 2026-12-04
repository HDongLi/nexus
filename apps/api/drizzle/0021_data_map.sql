CREATE TABLE "data_map_locations" (
	"binding_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"deployed_commit" text DEFAULT '' NOT NULL,
	"measured_at" timestamp with time zone,
	"problem" text DEFAULT '' NOT NULL,
	"declaration" jsonb NOT NULL,
	"paths" jsonb NOT NULL,
	"audit" jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "data_map_rounds" (
	"id" integer PRIMARY KEY NOT NULL,
	"started_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "data_map_locations" ADD CONSTRAINT "data_map_locations_binding_id_deploy_bindings_id_fk" FOREIGN KEY ("binding_id") REFERENCES "public"."deploy_bindings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "data_map_locations_project_idx" ON "data_map_locations" USING btree ("project_id");