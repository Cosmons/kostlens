import { eq } from "drizzle-orm";
import { projects, type Db } from "@kostlens/db";

/**
 * A project's UUID, from the id the API returns.
 *
 * The API speaks one id, the twelve-character public one, and the UUID never leaves
 * the database. A test that writes straight into a table needs the real foreign key,
 * and that is all this function exists to give.
 *
 * Test-only. In production, code that needs the UUID already has it: the access
 * gates (`accessibleProject`, `manageableProject`) return the whole row.
 */
export async function projectUuid(db: Db, publicId: string): Promise<string> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.publicId, publicId))
    .limit(1);
  if (!row) throw new Error(`no project with public_id ${publicId}`);
  return row.id;
}
