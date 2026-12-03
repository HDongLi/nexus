CREATE TABLE "project_docs_uploads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"project_id" uuid NOT NULL,
	"path" text NOT NULL,
	"declared_bytes" bigint NOT NULL,
	"received_bytes" bigint DEFAULT 0 NOT NULL,
	"status" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"last_active_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "project_docs_uploads_status_check" CHECK ("project_docs_uploads"."status" in ('uploading', 'done', 'failed', 'canceled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "project_docs_uploads_one_open_per_path" ON "project_docs_uploads" USING btree ("project_id","path") WHERE "project_docs_uploads"."status" = 'uploading';--> statement-breakpoint
CREATE INDEX "project_docs_uploads_latest_idx" ON "project_docs_uploads" USING btree ("project_id","path","seq");--> statement-breakpoint
CREATE INDEX "project_docs_uploads_idle_idx" ON "project_docs_uploads" USING btree ("last_active_at") WHERE "project_docs_uploads"."status" = 'uploading';--> statement-breakpoint
CREATE INDEX "project_docs_uploads_settled_idx" ON "project_docs_uploads" USING btree ("finished_at") WHERE "project_docs_uploads"."status" <> 'uploading';