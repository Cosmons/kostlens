import { beforeAll, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { projects, schema, type Db } from "@kostlens/db";
import {
  CompositeNotifier,
  FINANCE_ALERT_KINDS,
  OnlyKinds,
  ProjectAlertRouter,
  ResendNotifier,
  SlackNotifier,
} from "./channels.js";
import type { AlertPayload, Notifier } from "./notifier.js";

const alert: AlertPayload = {
  projectId: "p1",
  kind: "anomaly",
  title: "Spend anomaly",
  body: "10x your average",
};

describe("SlackNotifier", () => {
  it("posts the alert to the webhook", async () => {
    const fetchFn = vi.fn(async () => new Response("ok", { status: 200 }));
    await new SlackNotifier("https://hooks.slack.test/T1", fetchFn as unknown as typeof fetch).send(
      alert,
    );

    const [url, init] = fetchFn.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://hooks.slack.test/T1");
    expect(JSON.parse(String(init.body))).toEqual({
      text: "*Spend anomaly*\n10x your average",
    });
  });

  it("throws on non-2xx so the composite can log it", async () => {
    const fetchFn = vi.fn(async () => new Response("no", { status: 500 }));
    await expect(
      new SlackNotifier("https://hooks.slack.test/T1", fetchFn as unknown as typeof fetch).send(
        alert,
      ),
    ).rejects.toThrow("500");
  });
});

describe("ResendNotifier", () => {
  it("sends the e-mail with auth header", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 }));
    await new ResendNotifier({
      apiKey: "re_test",
      from: "alerts@kostlens.dev",
      to: "owner@kostlens.dev",
      fetchFn: fetchFn as unknown as typeof fetch,
    }).send(alert);

    const [url, init] = fetchFn.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer re_test");
    expect(JSON.parse(String(init.body))).toMatchObject({
      subject: "Spend anomaly",
      to: ["owner@kostlens.dev"],
    });
  });
});

describe("CompositeNotifier", () => {
  it("one failing channel never blocks the others", async () => {
    const delivered: string[] = [];
    const failing: Notifier = {
      send: async () => {
        throw new Error("down");
      },
    };
    const working: Notifier = {
      send: async (a) => {
        delivered.push(a.title);
      },
    };

    await expect(
      new CompositeNotifier([failing, working]).send(alert),
    ).resolves.toBeUndefined();
    expect(delivered).toEqual(["Spend anomaly"]);
  });
});

describe("OnlyKinds", () => {
  it("passes the kinds it was given and silently drops the rest", async () => {
    const heard: string[] = [];
    const inner: Notifier = { send: async (a) => void heard.push(a.kind) };
    const filtered = new OnlyKinds(inner, new Set(["reconcile_drift"]));

    await filtered.send({ ...alert, kind: "reconcile_drift" });
    await filtered.send({ ...alert, kind: "anomaly" });
    await filtered.send({ ...alert, kind: "budget_100" });

    expect(heard).toEqual(["reconcile_drift"]);
  });

  it("guards the set finance actually gets", async () => {
    // Written as a value assertion and not a loop over the set: the whole risk
    // here is somebody widening it later without noticing that the field's
    // label on screen names these two and promises nothing else arrives.
    expect([...FINANCE_ALERT_KINDS].sort()).toEqual(["month_moved", "reconcile_drift"]);
  });
});

describe("ProjectAlertRouter, with a finance address", () => {
  let db: Db;
  const projectId = "00000000-0000-4000-8000-000000000001";

  beforeAll(async () => {
    const pglite = drizzle(new PGlite(), { schema });
    await migrate(pglite, {
      migrationsFolder: path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../packages/db/drizzle",
      ),
    });
    db = pglite as unknown as Db;
    await db.insert(projects).values({
      id: projectId,
      publicId: "k3f9x2m7qd",
      name: "checkout",
      alertEmail: "eng@company.test",
      financeEmail: "finance@company.test",
    });
  });

  /** Every address a pass of the router mailed, in order. */
  async function recipientsFor(kind: AlertPayload["kind"]): Promise<string[]> {
    const sent: string[] = [];
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      for (const to of JSON.parse(String(init.body)).to as string[]) sent.push(to);
      return new Response("{}", { status: 200 });
    });
    const router = new ProjectAlertRouter(db, {
      resend: { apiKey: "re_test", from: "alerts@kostlens.dev" },
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await (await router.notifierFor(projectId)).send({ ...alert, kind });
    return sent;
  }

  it("adds finance to both month-close alerts without removing engineering", async () => {
    // Both recipients, deliberately. A gap between our figure and the
    // provider's is most often missing instrumentation, and finance cannot fix
    // that; a signed month that moved was usually moved BY the backfill, which
    // is ours too.
    for (const kind of ["reconcile_drift", "month_moved"] as const) {
      expect((await recipientsFor(kind)).sort()).toEqual([
        "eng@company.test",
        "finance@company.test",
      ]);
    }
  });

  it("never sends finance an engineering alert", async () => {
    // The promise printed under the field. If this breaks, somebody in finance
    // is woken up by a rate limit and mutes the sender, which costs the alert
    // that mattered.
    expect(await recipientsFor("anomaly")).toEqual(["eng@company.test"]);
    expect(await recipientsFor("connection_broken")).toEqual(["eng@company.test"]);
    expect(await recipientsFor("budget_100")).toEqual(["eng@company.test"]);
  });
});
