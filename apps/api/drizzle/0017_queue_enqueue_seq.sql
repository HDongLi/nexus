ALTER TABLE "queue_tasks" ADD COLUMN "enqueue_seq" bigserial NOT NULL;--> statement-breakpoint
-- 2026-12-03 T-0044（第 5 片审查 D-07）。加列那句给已有的行补号时走的是表的物理次序，不保证是入队的先后。
-- 已有的行原先按 (created_at, id) 排——旧实现的清单次序——照同一个次序重新编号，老数据的可见次序一格不动。
UPDATE "queue_tasks" AS t
SET "enqueue_seq" = numbered.n
FROM (
  SELECT "id", row_number() OVER (ORDER BY "created_at", "id") AS n
  FROM "queue_tasks"
) AS numbered
WHERE t."id" = numbered."id";--> statement-breakpoint
-- 序列拨到已有的最大号之后：下一条插入拿到的号一定比所有老行都大。不指望「加列时库怎么补号」。
-- 表是空的就不拨（WHERE 不成立，setval 不执行）：空表上的序列还没用过、下一个号就是 1，拨成 0 反而越界。
SELECT setval(
  pg_get_serial_sequence('queue_tasks', 'enqueue_seq'),
  (SELECT max("enqueue_seq") FROM "queue_tasks")
)
WHERE EXISTS (SELECT 1 FROM "queue_tasks");
