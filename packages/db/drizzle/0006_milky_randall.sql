ALTER TABLE "model_prices" ADD COLUMN "long_context_threshold" integer;--> statement-breakpoint
ALTER TABLE "model_prices" ADD COLUMN "long_input_per_mtok" numeric(12, 6);--> statement-breakpoint
ALTER TABLE "model_prices" ADD COLUMN "long_output_per_mtok" numeric(12, 6);--> statement-breakpoint
ALTER TABLE "model_prices" ADD COLUMN "long_cached_input_per_mtok" numeric(12, 6);