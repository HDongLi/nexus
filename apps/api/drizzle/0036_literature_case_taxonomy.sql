CREATE TABLE "literature_case_objects" (
	"case_id" uuid NOT NULL,
	"object_type" text NOT NULL,
	"object_id" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "literature_case_objects_pk" PRIMARY KEY("case_id","object_type","object_id"),
	CONSTRAINT "literature_case_objects_type_check" CHECK ("literature_case_objects"."object_type" in ('project', 'host', 'release', 'feedback', 'sandbox', 'ai_route', 'external'))
);
--> statement-breakpoint
ALTER TABLE "literature_cases" ADD COLUMN "business_domain" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "literature_cases" ADD COLUMN "intent_genre" text DEFAULT 'evolution' NOT NULL;--> statement-breakpoint
ALTER TABLE "literature_cases" ADD COLUMN "taxonomy_overridden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "literature_case_objects" ADD CONSTRAINT "literature_case_objects_case_id_literature_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."literature_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "literature_case_objects_type_id_idx" ON "literature_case_objects" USING btree ("object_type","object_id");--> statement-breakpoint
CREATE INDEX "literature_cases_domain_activity_idx" ON "literature_cases" USING btree ("business_domain","last_activity_at" desc);--> statement-breakpoint
CREATE INDEX "literature_cases_genre_activity_idx" ON "literature_cases" USING btree ("intent_genre","last_activity_at" desc);--> statement-breakpoint
ALTER TABLE "literature_cases" ADD CONSTRAINT "literature_cases_business_domain_len_check" CHECK (char_length("literature_cases"."business_domain") <= 32);--> statement-breakpoint
ALTER TABLE "literature_cases" ADD CONSTRAINT "literature_cases_intent_genre_check" CHECK ("literature_cases"."intent_genre" in ('creation', 'evolution', 'remediation', 'incident', 'governance'));