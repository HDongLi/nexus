CREATE TABLE "receipts" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"sandbox_id" uuid,
	"audience" text NOT NULL,
	"status" text NOT NULL,
	"report" text NOT NULL,
	"asks" jsonb NOT NULL,
	"emits" jsonb NOT NULL,
	"text" text,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session_attachments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"kind" text NOT NULL,
	"stored_ext" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session_credentials" (
	"id" uuid PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session_entries" (
	"session_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"tool" text NOT NULL,
	"call_id" text NOT NULL,
	"sender_id" uuid,
	"attachments" jsonb NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"truncated" boolean NOT NULL,
	"delivered" boolean NOT NULL,
	CONSTRAINT "session_entries_session_id_seq_pk" PRIMARY KEY("session_id","seq")
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"assistant" text NOT NULL,
	"sandbox_id" uuid,
	"status" text NOT NULL,
	"working" boolean NOT NULL,
	"created_by_id" uuid,
	"context_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"last_activity_at" timestamp with time zone NOT NULL,
	"last_seq" integer NOT NULL,
	"last_exit_at" timestamp with time zone,
	"last_exit_code" integer,
	"last_exit_reason" text
);
--> statement-breakpoint
CREATE INDEX "receipts_project_id_idx" ON "receipts" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "session_attachments_created_at_idx" ON "session_attachments" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "session_credentials_token_hash_unique" ON "session_credentials" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "session_credentials_session_id_idx" ON "session_credentials" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "session_entries_session_seq_idx" ON "session_entries" USING btree ("session_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_project_main_unique" ON "sessions" USING btree ("project_id") WHERE kind = 'main';--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_project_chat_name_unique" ON "sessions" USING btree ("project_id","name") WHERE kind = 'chat';--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_sandbox_id_unique" ON "sessions" USING btree ("sandbox_id");--> statement-breakpoint
CREATE INDEX "sessions_project_id_idx" ON "sessions" USING btree ("project_id");