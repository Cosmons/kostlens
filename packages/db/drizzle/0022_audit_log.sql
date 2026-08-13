CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid,
	"actor_user_id" text,
	"actor_email" text NOT NULL,
	"action" text NOT NULL,
	"target" text DEFAULT '' NOT NULL,
	"details" jsonb,
	"ts" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "public_id" SET DEFAULT substr(md5(gen_random_uuid()::text), 1, 12);--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "public_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_log_org_ts_idx" ON "audit_log" USING btree ("organization_id","ts");