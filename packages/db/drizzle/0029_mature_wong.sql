CREATE TABLE "month_closes" (
	"project_id" uuid NOT NULL,
	"month" text NOT NULL,
	"provider" text NOT NULL,
	"tracked_usd" numeric(16, 8) NOT NULL,
	"reported_usd" numeric(16, 8) NOT NULL,
	"delta_usd" numeric(16, 8) NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_by" text NOT NULL,
	CONSTRAINT "month_closes_project_id_month_provider_pk" PRIMARY KEY("project_id","month","provider")
);
--> statement-breakpoint
ALTER TABLE "month_closes" ADD CONSTRAINT "month_closes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;