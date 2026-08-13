-- The id that shows up in the URL. The primary key stays the UUID: seven
-- tables point at it, and swapping that would mean migrating seven tables to
-- change how a string looks. This column is a second name for the same row.
ALTER TABLE "projects" ADD COLUMN "public_id" text;--> statement-breakpoint

-- Deterministic backfill, derived from the row's own UUID: since the UUID is
-- unique, so is its md5, and there is no risk of two rows drawing the same
-- value mid-migration. It comes BEFORE the NOT NULL, or the migration fails on
-- any database that already has a project.
UPDATE "projects" SET "public_id" = substr(md5("id"::text), 1, 12) WHERE "public_id" IS NULL;--> statement-breakpoint

-- The default lives in the DATABASE, not in the API code, on purpose: every
-- path that creates a project gets an id - the API, the development seed, the
-- tests - without anyone having to remember. A default only in the app would
-- invite a row without public_id to appear through the path nobody reviewed.
ALTER TABLE "projects" ALTER COLUMN "public_id" SET DEFAULT substr(md5(gen_random_uuid()::text), 1, 12);--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "public_id" SET NOT NULL;--> statement-breakpoint

-- 12 hex characters are 48 bits: the first collision shows up around 16
-- million projects, and the unique index turns that remote case into an insert
-- error instead of two projects sharing a URL.
CREATE UNIQUE INDEX "projects_public_id_idx" ON "projects" USING btree ("public_id");
