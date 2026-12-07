CREATE TABLE "identity_oidc_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"external_username" text DEFAULT '' NOT NULL,
	"external_display_name" text DEFAULT '' NOT NULL,
	"last_login_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identity_oidc_states" (
	"state_hash" text PRIMARY KEY NOT NULL,
	"code_verifier" text NOT NULL,
	"next_path" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "identity_sessions" ADD COLUMN "auth_method" text DEFAULT 'password' NOT NULL;--> statement-breakpoint
ALTER TABLE "identity_oidc_links" ADD CONSTRAINT "identity_oidc_links_user_id_identity_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."identity_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "identity_oidc_links_issuer_subject_idx" ON "identity_oidc_links" USING btree ("issuer","subject");--> statement-breakpoint
CREATE UNIQUE INDEX "identity_oidc_links_user_issuer_idx" ON "identity_oidc_links" USING btree ("user_id","issuer");--> statement-breakpoint
CREATE INDEX "identity_oidc_states_expires_at_idx" ON "identity_oidc_states" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "identity_sessions" ADD CONSTRAINT "identity_sessions_auth_method_check" CHECK ("identity_sessions"."auth_method" in ('password', 'oidc'));