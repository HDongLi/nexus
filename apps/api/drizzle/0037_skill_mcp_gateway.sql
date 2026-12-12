CREATE TABLE "mcp_gateway_global_servers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"transport" text NOT NULL,
	"url" text DEFAULT '' NOT NULL,
	"auth_header_name" text DEFAULT '' NOT NULL,
	"secret_cipher" text DEFAULT '' NOT NULL,
	"secret_mask" text DEFAULT '' NOT NULL,
	"command" text DEFAULT '' NOT NULL,
	"args_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"env_names_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mcp_gw_global_servers_transport_check" CHECK ("mcp_gateway_global_servers"."transport" IN ('http', 'stdio'))
);
--> statement-breakpoint
CREATE TABLE "mcp_gateway_global_skills" (
	"id" uuid PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"content_markdown" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_gateway_project_servers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"transport" text DEFAULT 'http' NOT NULL,
	"url" text NOT NULL,
	"auth_header_name" text DEFAULT '' NOT NULL,
	"secret_cipher" text DEFAULT '' NOT NULL,
	"secret_mask" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mcp_gw_project_servers_http_only_check" CHECK ("mcp_gateway_project_servers"."transport" = 'http')
);
--> statement-breakpoint
CREATE TABLE "mcp_gateway_project_skills" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"content_markdown" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_gateway_server_bindings" (
	"project_id" uuid NOT NULL,
	"global_server_id" uuid NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mcp_gw_server_bindings_pkey" PRIMARY KEY("project_id","global_server_id")
);
--> statement-breakpoint
CREATE TABLE "mcp_gateway_skill_bindings" (
	"project_id" uuid NOT NULL,
	"global_skill_id" uuid NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mcp_gw_skill_bindings_pkey" PRIMARY KEY("project_id","global_skill_id")
);
--> statement-breakpoint
CREATE TABLE "mcp_gateway_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"rate_limit_per_minute" integer DEFAULT 60 NOT NULL,
	"expires_at" timestamp with time zone,
	"minute_window" text DEFAULT '' NOT NULL,
	"minute_count" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mcp_gateway_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "mcp_gw_tokens_rate_check" CHECK ("mcp_gateway_tokens"."rate_limit_per_minute" >= 1 AND "mcp_gateway_tokens"."rate_limit_per_minute" <= 1000),
	CONSTRAINT "mcp_gw_tokens_minute_count_check" CHECK ("mcp_gateway_tokens"."minute_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "mcp_gateway_project_servers" ADD CONSTRAINT "mcp_gateway_project_servers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_gateway_project_skills" ADD CONSTRAINT "mcp_gateway_project_skills_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_gateway_server_bindings" ADD CONSTRAINT "mcp_gateway_server_bindings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_gateway_server_bindings" ADD CONSTRAINT "mcp_gateway_server_bindings_global_server_id_mcp_gateway_global_servers_id_fk" FOREIGN KEY ("global_server_id") REFERENCES "public"."mcp_gateway_global_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_gateway_skill_bindings" ADD CONSTRAINT "mcp_gateway_skill_bindings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_gateway_skill_bindings" ADD CONSTRAINT "mcp_gateway_skill_bindings_global_skill_id_mcp_gateway_global_skills_id_fk" FOREIGN KEY ("global_skill_id") REFERENCES "public"."mcp_gateway_global_skills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_gateway_tokens" ADD CONSTRAINT "mcp_gateway_tokens_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_gw_global_servers_slug_lower_idx" ON "mcp_gateway_global_servers" USING btree (lower("slug"));--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_gw_global_skills_slug_lower_idx" ON "mcp_gateway_global_skills" USING btree (lower("slug"));--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_gw_project_servers_proj_slug_lower_idx" ON "mcp_gateway_project_servers" USING btree ("project_id",lower("slug"));--> statement-breakpoint
CREATE INDEX "mcp_gw_project_servers_proj_idx" ON "mcp_gateway_project_servers" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_gw_project_skills_proj_slug_lower_idx" ON "mcp_gateway_project_skills" USING btree ("project_id",lower("slug"));--> statement-breakpoint
CREATE INDEX "mcp_gw_project_skills_proj_idx" ON "mcp_gateway_project_skills" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_gw_tokens_proj_name_lower_idx" ON "mcp_gateway_tokens" USING btree ("project_id",lower("name"));--> statement-breakpoint
CREATE INDEX "mcp_gw_tokens_proj_created_idx" ON "mcp_gateway_tokens" USING btree ("project_id","created_at" desc);