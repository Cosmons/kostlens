ALTER TABLE "events" ADD COLUMN "price_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "org_plans" ADD COLUMN "previous_plan" text;--> statement-breakpoint
ALTER TABLE "org_plans" ADD COLUMN "downgraded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "alert_email" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "slack_webhook_url" text;--> statement-breakpoint
CREATE INDEX "events_price_backfill_idx" ON "events" USING btree ("price_unknown","price_attempts","ts");