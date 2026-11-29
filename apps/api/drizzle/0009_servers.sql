CREATE TABLE "group_servers" (
	"server_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	CONSTRAINT "group_servers_server_id_group_id_pk" PRIMARY KEY("server_id","group_id")
);
--> statement-breakpoint
CREATE TABLE "server_settings" (
	"server_id" uuid PRIMARY KEY NOT NULL,
	"conn_user" text,
	"conn_host" text,
	"conn_port" integer,
	"app_root" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "servers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"base_url" text NOT NULL,
	"avatar" text NOT NULL,
	"note" text NOT NULL,
	"reachability" text DEFAULT 'unknown' NOT NULL,
	"reachability_checked_at" timestamp with time zone,
	"last_reachable_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "servers_reachability_check" CHECK ("servers"."reachability" in ('ok', 'unreachable', 'unknown'))
);
--> statement-breakpoint
ALTER TABLE "group_servers" ADD CONSTRAINT "group_servers_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_servers" ADD CONSTRAINT "group_servers_group_id_identity_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."identity_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_settings" ADD CONSTRAINT "server_settings_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "group_servers_group_id_idx" ON "group_servers" USING btree ("group_id");--> statement-breakpoint
CREATE UNIQUE INDEX "servers_name_lower_idx" ON "servers" USING btree (lower("name"));