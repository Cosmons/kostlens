import { beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { schema, unknownMetrics, type Db } from "@kostlens/db";
import { alertUnknownMetrics, type OperatorMailer } from "./unknown-metrics.js";

let db: Db;

/** Collects what would be sent; `fail` simulates Resend being down. */
class FakeMailer implements OperatorMailer {
  sent: { subject: string; body: string }[] = [];
  fail = false;
  async send(subject: string, body: string): Promise<void> {
    if (this.fail) throw new Error("resend HTTP 500");
    this.sent.push({ subject, body });
  }
}

beforeEach(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  await migrate(pglite, {
    migrationsFolder: path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../packages/db/drizzle",
    ),
  });
  db = pglite as unknown as Db;
});

describe("unknown OTLP metric warning", () => {
  it("warns once and does not repeat, so an insistent exporter never becomes spam", async () => {
    // The real case: an exporter sends the same unknown metric every minute.
    // One email a minute would make the next REAL warning get ignored along
    // with the rest.
    await db.insert(unknownMetrics).values({ name: "gen_ai.client.tokens.v2", hits: 47 });

    const mailer = new FakeMailer();
    expect(await alertUnknownMetrics(db, mailer)).toEqual({ alerted: 1 });
    expect(mailer.sent).toHaveLength(1);

    // The pass runs every 5 minutes: the second one has to be silent.
    expect(await alertUnknownMetrics(db, mailer)).toEqual({ alerted: 0 });
    expect(mailer.sent).toHaveLength(1);
  });

  it("the email states the NAME and the consequence, not just that something happened", async () => {
    await db.insert(unknownMetrics).values({ name: "claude_code.tokens.total", hits: 3 });
    const mailer = new FakeMailer();
    await alertUnknownMetrics(db, mailer);

    const { subject, body } = mailer.sent[0]!;
    expect(subject).toContain("unknown OTLP metric");
    // Without the name, the email forces someone into the server to find out.
    expect(body).toContain("claude_code.tokens.total");
    expect(body).toContain("3×");
    // The consequence is what makes someone act instead of filing it away.
    expect(body).toContain("NOT being counted");
    // And the path to the fix, so nobody has to remember where it lives.
    expect(body).toContain("TOKEN_METRICS");
  });

  it("a failed email does NOT lose the warning: it retries on the next pass", async () => {
    // Marking as warned before sending would turn a delivery failure into a
    // warning lost forever, exactly what this job exists to prevent. The test
    // proves the order is right.
    await db.insert(unknownMetrics).values({ name: "something.new", hits: 1 });

    const mailer = new FakeMailer();
    mailer.fail = true;
    await expect(alertUnknownMetrics(db, mailer)).rejects.toThrow();

    const [row] = await db.select().from(unknownMetrics);
    expect(row!.alertedAt).toBeNull();

    // Resend is back: the warning goes out.
    mailer.fail = false;
    expect(await alertUnknownMetrics(db, mailer)).toEqual({ alerted: 1 });
    expect(mailer.sent).toHaveLength(1);
  });

  it("nothing pending means no email", async () => {
    const mailer = new FakeMailer();
    expect(await alertUnknownMetrics(db, mailer)).toEqual({ alerted: 0 });
    expect(mailer.sent).toHaveLength(0);
  });

  it("a NEW name after a warning was already sent warns again", async () => {
    // The silence is per name, not forever: if the provider renames a second
    // metric, that is a new fact and it has to arrive.
    await db.insert(unknownMetrics).values({ name: "first.name" });
    const mailer = new FakeMailer();
    await alertUnknownMetrics(db, mailer);

    await db.insert(unknownMetrics).values({ name: "second.name" });
    expect(await alertUnknownMetrics(db, mailer)).toEqual({ alerted: 1 });
    expect(mailer.sent).toHaveLength(2);
    expect(mailer.sent[1]!.body).toContain("second.name");
    expect(mailer.sent[1]!.body).not.toContain("first.name");
  });
});

describe("abuse: names coming from the client", () => {
  it("does not send a wall of 200 names in the email", async () => {
    // The metric name comes from the client payload. Someone pushing junk
    // through a valid key would produce an unreadable email, and a warning
    // nobody reads is a warning that does not exist.
    await db.insert(unknownMetrics).values(
      Array.from({ length: 200 }, (_, i) => ({ name: `token.junk.${i}` })),
    );

    const mailer = new FakeMailer();
    expect(await alertUnknownMetrics(db, mailer)).toEqual({ alerted: 200 });

    const { body } = mailer.sent[0]!;
    expect(body).toContain("token.junk.0");
    expect(body).toContain("and 180 more name(s)");
    // 199 is past the cut: if it showed up, the cut would not be in force.
    expect(body).not.toContain("token.junk.199");
    // And the email says this does NOT look like a rename, which changes what to do.
    expect(body).toContain("pushing junk");
  });
});
