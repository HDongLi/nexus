CREATE TABLE "agent_topology_edges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"from_node_id" text NOT NULL,
	"to_node_id" text NOT NULL,
	"edge_kind" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_topology_edges_no_self_loop_check" CHECK ("agent_topology_edges"."from_node_id" <> "agent_topology_edges"."to_node_id"),
	CONSTRAINT "agent_topology_edges_kind_check" CHECK ("agent_topology_edges"."edge_kind" IN ('supervises', 'collaborates'))
);
--> statement-breakpoint
CREATE TABLE "agent_topology_nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"functional_role" text NOT NULL,
	"domain_category" text DEFAULT '' NOT NULL,
	"charter_prompt" text DEFAULT '' NOT NULL,
	"inherited_skills" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"host_project_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_topology_nodes_id_prefix_check" CHECK ("agent_topology_nodes"."id" LIKE 'func:%'),
	CONSTRAINT "agent_topology_nodes_role_check" CHECK ("agent_topology_nodes"."functional_role" IN ('executive', 'domain_lead', 'triage', 'security_reviewer', 'ops_inspector'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "agent_topology_edges_pair_kind_idx" ON "agent_topology_edges" USING btree ("from_node_id","to_node_id","edge_kind");--> statement-breakpoint
CREATE INDEX "agent_topology_edges_from_idx" ON "agent_topology_edges" USING btree ("from_node_id");--> statement-breakpoint
CREATE INDEX "agent_topology_edges_to_idx" ON "agent_topology_edges" USING btree ("to_node_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_topology_nodes_lower_name_idx" ON "agent_topology_nodes" USING btree (lower("name"));