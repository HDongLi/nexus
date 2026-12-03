CREATE TABLE "feedback_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"created_by_id" uuid NOT NULL,
	"type" text NOT NULL,
	"text" text NOT NULL,
	"status" text NOT NULL,
	"task_id" uuid,
	"merge_commit" text,
	"like_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "feedback_items_type_check" CHECK ("feedback_items"."type" in ('bug', 'idea', 'question')),
	CONSTRAINT "feedback_items_status_check" CHECK ("feedback_items"."status" in ('pending', 'questioned', 'queued', 'done', 'rejected')),
	CONSTRAINT "feedback_items_merge_commit_check" CHECK ("feedback_items"."merge_commit" is null or "feedback_items"."merge_commit" ~ '^[0-9a-f]{40}$'),
	CONSTRAINT "feedback_items_like_count_check" CHECK ("feedback_items"."like_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "feedback_likes" (
	"item_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "feedback_likes_item_id_user_id_pk" PRIMARY KEY("item_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "feedback_posts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"item_id" uuid NOT NULL,
	"seq" bigserial NOT NULL,
	"kind" text NOT NULL,
	"created_by_id" uuid,
	"text" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "feedback_posts_kind_check" CHECK ("feedback_posts"."kind" in ('user', 'answer', 'notice', 'internal'))
);
--> statement-breakpoint
ALTER TABLE "feedback_likes" ADD CONSTRAINT "feedback_likes_item_id_feedback_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."feedback_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback_posts" ADD CONSTRAINT "feedback_posts_item_id_feedback_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."feedback_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "feedback_items_creator_idx" ON "feedback_items" USING btree ("created_by_id","created_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX "feedback_items_pool_idx" ON "feedback_items" USING btree ("created_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX "feedback_items_status_idx" ON "feedback_items" USING btree ("status");--> statement-breakpoint
CREATE INDEX "feedback_posts_item_seq_idx" ON "feedback_posts" USING btree ("item_id","seq");