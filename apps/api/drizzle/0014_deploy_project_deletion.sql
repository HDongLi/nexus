ALTER TABLE "deploy_bindings" DROP CONSTRAINT "deploy_bindings_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "deploy_releases" DROP CONSTRAINT "deploy_releases_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "deploy_bindings" ADD CONSTRAINT "deploy_bindings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;