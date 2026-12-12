ALTER TABLE "literature_case_objects" DROP CONSTRAINT "literature_case_objects_type_check";--> statement-breakpoint
ALTER TABLE "literature_case_objects" ADD COLUMN "object_uri" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "literature_cases" ADD COLUMN "business_domains" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "literature_cases" ADD COLUMN "origin_intent" text DEFAULT 'evolution' NOT NULL;--> statement-breakpoint
UPDATE "literature_cases" SET "origin_intent" = "intent_genre";--> statement-breakpoint
UPDATE "literature_cases" SET "business_domains" = CASE WHEN "business_domain" <> '' THEN jsonb_build_array("business_domain") ELSE '[]'::jsonb END;--> statement-breakpoint
UPDATE "literature_case_objects" SET "object_uri" = 'nx://' || "object_type" || '/' || "object_id" WHERE "object_uri" = '';--> statement-breakpoint
CREATE INDEX "literature_case_objects_uri_idx" ON "literature_case_objects" USING btree ("object_uri");--> statement-breakpoint
CREATE INDEX "literature_cases_domains_gin_idx" ON "literature_cases" USING gin ("business_domains");--> statement-breakpoint
ALTER TABLE "literature_case_objects" ADD CONSTRAINT "literature_case_objects_type_check" CHECK ("literature_case_objects"."object_type" in ('project', 'host', 'release', 'feedback', 'sandbox', 'ai_route', 'mcp_server', 'skill', 'agent_role', 'external'));--> statement-breakpoint
ALTER TABLE "literature_cases" ADD CONSTRAINT "literature_cases_origin_intent_check" CHECK ("literature_cases"."origin_intent" in ('creation', 'evolution', 'remediation', 'incident', 'governance'));
