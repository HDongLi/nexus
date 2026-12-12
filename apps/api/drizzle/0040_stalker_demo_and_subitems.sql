-- 2026-12-12 T-0135：Stalker DEMO 深化（设计 §3.1–§3.3）。
-- 球权收敛为组织责任主体，原技术执行载体 project_queue / sandbox_session 并入 agent_role，
-- 排队还是在沙盒里跑改由正交列 execution_stage 表达；另加立约锁 has_pledged 与违约性质 breach_kind。
-- 次序有讲究：旧 stalker_items_ball_kind_check 不认 agent_role，回填 ball_kind 之前必须先删它，
-- 否则存量库上 UPDATE 当场撞约束（空库重放看不出来，见 stalker-migration.integration.test.ts）。
-- stalker_steps 原本没有 ball_kind CHECK，只回填、首次新增，不对它 DROP。
ALTER TABLE "stalker_items" ADD COLUMN "execution_stage" text DEFAULT 'idle' NOT NULL;--> statement-breakpoint
ALTER TABLE "stalker_items" ADD COLUMN "has_pledged" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stalker_items" ADD COLUMN "breach_kind" text;--> statement-breakpoint
UPDATE "stalker_items" SET "execution_stage" = 'queued' WHERE "ball_kind" = 'project_queue' AND "is_terminal" = false;--> statement-breakpoint
UPDATE "stalker_items" SET "execution_stage" = 'in_sandbox' WHERE "ball_kind" = 'sandbox_session' AND "is_terminal" = false;--> statement-breakpoint
UPDATE "stalker_items" SET "has_pledged" = true WHERE "matrix_state" = 'pledge' OR EXISTS (SELECT 1 FROM "stalker_steps" s WHERE s."item_id" = "stalker_items"."id" AND s."to_state" = 'pledge');--> statement-breakpoint
UPDATE "stalker_items" SET "breach_kind" = CASE WHEN EXISTS (SELECT 1 FROM "stalker_steps" s WHERE s."item_id" = "stalker_items"."id" AND s."to_state" = 'pledge' AND s."occurred_at" <= "stalker_items"."breached_at") THEN 'pledge_breach' ELSE 'unaccepted_timeout' END WHERE "breached_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "stalker_items" DROP CONSTRAINT "stalker_items_ball_kind_check";--> statement-breakpoint
UPDATE "stalker_items" SET "ball_kind" = 'agent_role' WHERE "ball_kind" IN ('project_queue', 'sandbox_session');--> statement-breakpoint
UPDATE "stalker_steps" SET "ball_kind" = 'agent_role' WHERE "ball_kind" IN ('project_queue', 'sandbox_session');--> statement-breakpoint
CREATE INDEX "stalker_items_parent_idx" ON "stalker_items" USING btree ("parent_item_id","is_terminal") WHERE "stalker_items"."parent_item_id" is not null;--> statement-breakpoint
ALTER TABLE "stalker_items" ADD CONSTRAINT "stalker_items_execution_stage_check" CHECK ("stalker_items"."execution_stage" in ('idle', 'queued', 'in_sandbox', 'awaiting_child'));--> statement-breakpoint
ALTER TABLE "stalker_items" ADD CONSTRAINT "stalker_items_breach_kind_check" CHECK ("stalker_items"."breach_kind" is null or "stalker_items"."breach_kind" in ('unaccepted_timeout', 'pledge_breach'));--> statement-breakpoint
ALTER TABLE "stalker_items" ADD CONSTRAINT "stalker_items_ball_kind_check" CHECK ("stalker_items"."ball_kind" in ('system_admin', 'project_admin', 'agent_role', 'submitter', 'none'));--> statement-breakpoint
ALTER TABLE "stalker_steps" ADD CONSTRAINT "stalker_steps_ball_kind_check" CHECK ("stalker_steps"."ball_kind" in ('system_admin', 'project_admin', 'agent_role', 'submitter', 'none'));
