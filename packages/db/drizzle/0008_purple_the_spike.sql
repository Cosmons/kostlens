CREATE TABLE "pending_price_changes" (
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"input_per_mtok" numeric(12, 6) NOT NULL,
	"output_per_mtok" numeric(12, 6) NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_price_changes_provider_model_pk" PRIMARY KEY("provider","model")
);
