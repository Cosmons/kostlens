-- Order fixed by hand: drizzle-kit emitted the PK swap BEFORE the ADD COLUMN,
-- referencing a column that did not exist yet. Column first, key after.
ALTER TABLE "imported_usage_daily" ADD COLUMN "end_user_id" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "imported_usage_daily" DROP CONSTRAINT "imported_usage_daily_connection_id_day_model_pk";--> statement-breakpoint
ALTER TABLE "imported_usage_daily" ADD CONSTRAINT "imported_usage_daily_connection_id_day_model_end_user_id_pk" PRIMARY KEY("connection_id","day","model","end_user_id");
