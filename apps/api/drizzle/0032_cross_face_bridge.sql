CREATE TABLE "face_bridge_nonces" (
	"node_id" text NOT NULL,
	"nonce" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "face_bridge_nonces_node_id_nonce_pk" PRIMARY KEY("node_id","nonce")
);
--> statement-breakpoint
CREATE TABLE "face_bridge_outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"target_node" text NOT NULL,
	"kind" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "face_bridge_outbox_kind_check" CHECK ("face_bridge_outbox"."kind" in ('roster_sync', 'feedback_submit', 'feedback_reply', 'feedback_update')),
	CONSTRAINT "face_bridge_outbox_status_check" CHECK ("face_bridge_outbox"."status" in ('pending', 'delivered', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "face_bridge_tickets" (
	"ticket_hash" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"username" text NOT NULL,
	"source_node" text NOT NULL,
	"next_path" text DEFAULT '/dev' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "identity_sessions" DROP CONSTRAINT "identity_sessions_auth_method_check";--> statement-breakpoint
ALTER TABLE "feedback_items" ADD COLUMN "source_node" text;--> statement-breakpoint
ALTER TABLE "feedback_items" ADD COLUMN "remote_feedback_id" uuid;--> statement-breakpoint
ALTER TABLE "feedback_posts" ADD COLUMN "remote_post_id" uuid;--> statement-breakpoint
ALTER TABLE "identity_users" ADD COLUMN "source_node" text;--> statement-breakpoint
ALTER TABLE "identity_users" ADD COLUMN "synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "face_bridge_tickets" ADD CONSTRAINT "face_bridge_tickets_user_id_identity_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."identity_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "face_bridge_nonces_expires_at_idx" ON "face_bridge_nonces" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "face_bridge_outbox_pending_dedupe_idx" ON "face_bridge_outbox" USING btree ("target_node","dedupe_key") WHERE "face_bridge_outbox"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "face_bridge_outbox_due_idx" ON "face_bridge_outbox" USING btree ("status","next_attempt_at","id");--> statement-breakpoint
CREATE INDEX "face_bridge_tickets_expires_at_idx" ON "face_bridge_tickets" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_items_remote_source_unique" ON "feedback_items" USING btree ("source_node","remote_feedback_id") WHERE "feedback_items"."source_node" is not null and "feedback_items"."remote_feedback_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_posts_remote_post_unique" ON "feedback_posts" USING btree ("item_id","remote_post_id") WHERE "feedback_posts"."remote_post_id" is not null;--> statement-breakpoint
ALTER TABLE "identity_sessions" ADD CONSTRAINT "identity_sessions_auth_method_check" CHECK ("identity_sessions"."auth_method" in ('password', 'oidc', 'bridge'));