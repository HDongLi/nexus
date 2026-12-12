CREATE TABLE "ontology_cursors" (
	"consumer" text PRIMARY KEY NOT NULL,
	"last_event_id" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ontology_edges" (
	"from_uri" text NOT NULL,
	"relation" text NOT NULL,
	"to_uri" text NOT NULL,
	"lifecycle_state" text DEFAULT 'active' NOT NULL,
	"project_id" uuid,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_event_id" bigint NOT NULL,
	"last_event_id" bigint NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ontology_edges_pkey" PRIMARY KEY("from_uri","relation","to_uri"),
	CONSTRAINT "ontology_edges_relation_check" CHECK ("ontology_edges"."relation" IN ('deployed_on', 'bound_to', 'governed_by', 'exposes_tool', 'routes_via', 'collaborates_with')),
	CONSTRAINT "ontology_edges_lifecycle_check" CHECK ("ontology_edges"."lifecycle_state" IN ('active', 'retired'))
);
--> statement-breakpoint
CREATE TABLE "ontology_object_snapshots" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"uri" text NOT NULL,
	"event_id" bigint NOT NULL,
	"event_type" text NOT NULL,
	"lifecycle_state" text NOT NULL,
	"title" text NOT NULL,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"summary" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ontology_object_snapshots_lifecycle_check" CHECK ("ontology_object_snapshots"."lifecycle_state" IN ('active', 'retired'))
);
--> statement-breakpoint
CREATE TABLE "ontology_objects" (
	"uri" text PRIMARY KEY NOT NULL,
	"object_type" text NOT NULL,
	"object_id" text NOT NULL,
	"project_id" uuid,
	"title" text NOT NULL,
	"subtitle" text DEFAULT '' NOT NULL,
	"lifecycle_state" text DEFAULT 'active' NOT NULL,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_event_id" bigint NOT NULL,
	"last_event_id" bigint NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ontology_objects_uri_check" CHECK ("ontology_objects"."uri" LIKE 'nx://%/%'),
	CONSTRAINT "ontology_objects_type_check" CHECK ("ontology_objects"."object_type" IN ('project', 'host', 'release', 'feedback', 'sandbox', 'ai_route', 'mcp_server', 'skill', 'agent_role', 'external')),
	CONSTRAINT "ontology_objects_lifecycle_check" CHECK ("ontology_objects"."lifecycle_state" IN ('active', 'retired'))
);
--> statement-breakpoint
ALTER TABLE "ontology_object_snapshots" ADD CONSTRAINT "ontology_object_snapshots_uri_ontology_objects_uri_fk" FOREIGN KEY ("uri") REFERENCES "public"."ontology_objects"("uri") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ontology_edges_from_lifecycle_idx" ON "ontology_edges" USING btree ("from_uri","lifecycle_state");--> statement-breakpoint
CREATE INDEX "ontology_edges_to_lifecycle_idx" ON "ontology_edges" USING btree ("to_uri","lifecycle_state");--> statement-breakpoint
CREATE INDEX "ontology_edges_relation_lifecycle_idx" ON "ontology_edges" USING btree ("relation","lifecycle_state");--> statement-breakpoint
CREATE UNIQUE INDEX "ontology_object_snapshots_uri_event_unique" ON "ontology_object_snapshots" USING btree ("uri","event_id");--> statement-breakpoint
CREATE INDEX "ontology_object_snapshots_uri_id_idx" ON "ontology_object_snapshots" USING btree ("uri","id" desc);--> statement-breakpoint
CREATE UNIQUE INDEX "ontology_objects_type_id_unique" ON "ontology_objects" USING btree ("object_type","object_id");--> statement-breakpoint
CREATE INDEX "ontology_objects_type_lifecycle_updated_idx" ON "ontology_objects" USING btree ("object_type","lifecycle_state","updated_at" desc);--> statement-breakpoint
CREATE INDEX "ontology_objects_project_updated_idx" ON "ontology_objects" USING btree ("project_id","updated_at" desc);