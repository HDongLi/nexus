DROP INDEX "sessions_project_chat_name_unique";--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_project_chat_name_unique" ON "sessions" USING btree ("project_id","name") WHERE kind = 'chat' and archived_at is null;