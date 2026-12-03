CREATE TABLE "inspection_config" (
	"id" smallint PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"model_enabled" boolean NOT NULL,
	"model_url" text NOT NULL,
	"model_timeout_ms" integer NOT NULL,
	"model_threshold" double precision NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "inspection_config_id_check" CHECK ("inspection_config"."id" = 1),
	CONSTRAINT "inspection_config_timeout_check" CHECK ("inspection_config"."model_timeout_ms" >= 100 and "inspection_config"."model_timeout_ms" <= 30000),
	CONSTRAINT "inspection_config_threshold_check" CHECK ("inspection_config"."model_threshold" > 0 and "inspection_config"."model_threshold" < 1)
);
