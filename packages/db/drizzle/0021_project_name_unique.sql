-- Unique project name inside the organization.
--
-- This is not a tidiness question, it is a safety one: deleting a project
-- requires TYPING its name, and that lock exists because sibling projects have
-- similar names - the person has already decided to delete one, what they do
-- not double-check is WHICH. With two projects called "krayli" in the same
-- list, typing "krayli" confirms either of them: the protection is gone and
-- the dialog stays there asking for the name as if it were guarding something.
--
-- The API already refuses with a 409 and a readable message. This index is
-- what guarantees the same result when two tabs create the project at the same
-- instant, or when someone writes to the database from outside.
--
-- `lower()`: "Krayli" and "krayli" are the same word to whoever reads the
-- sidebar selector, and it is that reading the lock protects.
--
-- Renames duplicates that already exist before creating the index, or the
-- migration fails on any database that has one. The suffix is the occurrence
-- number, so the name guides whoever fixes it instead of turning into a hash.
WITH ranked AS (
  SELECT
    id,
    name,
    row_number() OVER (
      PARTITION BY organization_id, lower(name) ORDER BY created_at, id
    ) AS n
  FROM projects
  WHERE organization_id IS NOT NULL
)
UPDATE projects p
SET name = ranked.name || ' (' || ranked.n || ')'
FROM ranked
WHERE p.id = ranked.id AND ranked.n > 1;--> statement-breakpoint

-- organization_id NULL stays out: those are the development seeds, which do
-- not go through the API and have no team to confuse.
CREATE UNIQUE INDEX "projects_org_name_idx"
  ON "projects" (organization_id, lower(name))
  WHERE organization_id IS NOT NULL;
