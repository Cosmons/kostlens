import { asc, isNull, sql } from "drizzle-orm";
import { unknownMetrics, type Db } from "@kostlens/db";

/**
 * Tells the OPERATOR that an OTLP metric name we do not recognise arrived.
 *
 * It is the only early warning that a provider renamed its token metric. The
 * failure mode is the worst possible one: nothing breaks. There is no error,
 * no 500, the customer keeps exporting: the number on their dashboard simply
 * becomes smaller than the truth, silently. In a cost control product, that is
 * the most expensive defect there is.
 *
 * It goes to the operator and NOT to the project's channel: the person who can
 * fix it is the one who edits TOKEN_METRICS in our code. Sending it to the
 * customer would hand them a problem they have no way to solve.
 */
export interface OperatorMailer {
  send(subject: string, body: string): Promise<void>;
}

/**
 * How many names fit in one email. The name comes from the customer: someone
 * pushing junk would produce a wall of text nobody reads. Twenty names already
 * show the pattern, and the rest becomes a count.
 */
const MAX_NO_EMAIL = 20;

export async function alertUnknownMetrics(
  db: Db,
  mailer: OperatorMailer,
): Promise<{ alerted: number }> {
  const pending = await db
    .select()
    .from(unknownMetrics)
    .where(isNull(unknownMetrics.alertedAt))
    .orderBy(asc(unknownMetrics.firstSeenAt));

  if (pending.length === 0) return { alerted: 0 };

  const overflow = pending.length - MAX_NO_EMAIL;
  const lines = pending
    .slice(0, MAX_NO_EMAIL)
    .map(
      (m) =>
        `  ${m.name}\n` +
        `    seen ${m.hits}× · first at ${m.firstSeenAt.toISOString()} · last at ${m.lastSeenAt.toISOString()}`,
    )
    .join("\n\n");
  const andMore = overflow > 0 ? `\n\n  ...and ${overflow} more name(s).` : "";

  const body =
    `An OpenTelemetry exporter sent token metric(s) KostLens does not ` +
    `recognise:\n\n${lines}${andMore}\n\n` +
    (overflow > 0
      ? `Careful: this many distinct names does not look like a provider ` +
        `rename. It looks like someone pushing junk through an ingest key. ` +
        `Worth checking which project it came from before touching the code.\n\n`
      : "") +
    `Why this matters: spend reported under that name is NOT being counted. ` +
    `The customer's dashboard shows no error at all. Their number just ends up ` +
    `smaller than reality, which is the most expensive failure this product ` +
    `can have.\n\n` +
    `What to do:\n` +
    `  1. Confirm whether it is the new name of a metric we already understood ` +
    `(the provider renamed it) or something that was never ours.\n` +
    `  2. If it is a rename, add the name to TOKEN_METRICS ` +
    `(apps/ingest/src/otlp.ts) and ship it.\n` +
    `  3. Backfill reprices whatever arrives afterwards on its own; what came ` +
    `through under the unknown name was never stored and has to be reimported ` +
    `by the customer, if that is possible.\n\n` +
    `KostLens`;

  await mailer.send(
    `KostLens: unknown OTLP metric (${pending.length})`,
    body,
  );

  // Marked only AFTER the send succeeds: if the email fails, the row stays
  // pending and the next pass tries again. The opposite, marking first, would
  // turn a delivery failure into a warning lost forever, which is exactly what
  // this job exists to prevent.
  await db
    .update(unknownMetrics)
    .set({ alertedAt: sql`now()` })
    .where(isNull(unknownMetrics.alertedAt));

  return { alerted: pending.length };
}
