import { lt } from "drizzle-orm";
import { session, verification, type Db } from "@kostlens/db";

/**
 * Deletes sessions and tokens that have already expired.
 *
 * Better Auth creates the row and never comes back to it: an expired session
 * stays in the database forever, it just stops being accepted. The same goes
 * for the `verification` table, which holds one token per email confirmation,
 * email change and "forgot my password" request, including the ones nobody
 * ever clicked.
 *
 * On its own this brings nothing down: each row is a few hundred bytes. What
 * it prevents is the table becoming a permanent record of "every IP this
 * person has ever signed in from" for no purpose at all, which is exactly the
 * kind of accumulation the LGPD calls data kept beyond necessity, and which
 * the privacy policy promises not to do.
 *
 * The one-day grace after expiry exists in case of clock skew between the app
 * and the database, and to avoid deleting the row in the same minute someone
 * could be looking at the sessions screen.
 */
const GRACE_MS = 24 * 60 * 60 * 1000;

export async function purgeExpiredAuthRows(
  db: Db,
  now = new Date(),
): Promise<{ sessions: number; tokens: number }> {
  const cutoff = new Date(now.getTime() - GRACE_MS);

  const expiredSessions = await db
    .delete(session)
    .where(lt(session.expiresAt, cutoff))
    .returning({ id: session.id });

  // An expired token gets no grace: it is already worthless, and the password
  // reset one is sensitive material: the less time in the database, the better.
  const tokens = await db
    .delete(verification)
    .where(lt(verification.expiresAt, now))
    .returning({ id: verification.id });

  return { sessions: expiredSessions.length, tokens: tokens.length };
}
