ALTER TABLE "events" ADD COLUMN "cache_write_tokens" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "tier" text DEFAULT 'standard' NOT NULL;