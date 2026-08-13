import { and, eq, inArray, ne, sql } from "drizzle-orm";
import {
  alerts,
  apiKeys,
  auditLog,
  budgets,
  deploys,
  events,
  importedUsageDaily,
  modelPrices,
  orgPlans,
  projects,
  providerConnections,
  usageDaily,
  userDaily,
} from "./schema.js";
import { invitation, member, organization } from "./auth-schema.js";
import type { Db } from "./client.js";

/**
 * LGPD/GDPR account deletion. For every organization the user belongs to:
 * - other members remain → only this user's membership is removed;
 * - user is the LAST member → the whole organization is purged, children
 *   first (events, rollups, keys, alerts, budgets, deploys, connections,
 *   imported usage, projects, plan, invitations, memberships, org row).
 * Better Auth deletes the user/session/account rows afterwards.
 */
export async function purgeUserOrgs(
  db: Db,
  userId: string,
  /**
   * Runs with the organization id BEFORE it disappears. This is where billing
   * cancels the subscription: the purge deletes the row holding its Stripe id.
   */
  beforePurge?: (organizationId: string) => Promise<void>,
): Promise<{ purgedOrgs: number }> {
  const memberships = await db
    .select({ orgId: member.organizationId })
    .from(member)
    .where(eq(member.userId, userId));

  let purgedOrgs = 0;
  for (const { orgId } of memberships) {
    const others = await db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.organizationId, orgId), ne(member.userId, userId)))
      .limit(1);

    if (others.length > 0) {
      // If the person leaving was the owner and members remain, someone has to
      // become owner before the membership drops: otherwise the organization
      // stays alive and stuck, with nobody able to touch billing, invite or
      // delete it.
      //
      // WHO inherits cannot be "whatever the database returns first". Without
      // an ORDER BY, Postgres returns rows in whatever order suits it, and the
      // owner of a company would be drawn by lottery. The order here is one you
      // can defend in a conversation: an admin first, who already had the power
      // and only gains the title, and among equals the oldest, who was there
      // when this started.
      const [self] = await db
        .select({ role: member.role })
        .from(member)
        .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
        .limit(1);
      if (self?.role === "owner") {
        const [heir] = await db
          .select({ id: member.id })
          .from(member)
          .where(and(eq(member.organizationId, orgId), ne(member.userId, userId)))
          .orderBy(sql`case when ${member.role} = 'admin' then 0 else 1 end`, member.createdAt)
          .limit(1);
        if (heir) {
          await db
            .update(member)
            .set({ role: "owner" })
            .where(and(eq(member.organizationId, orgId), eq(member.id, heir.id)));
        }
      }
      await db
        .delete(member)
        .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
      continue;
    }

    // Before the purge, not after: afterwards the row holding the Stripe
    // subscription id is already gone, and there is nothing left to cancel.
    if (beforePurge) await beforePurge(orgId);
    await purgeOrg(db, orgId);
    purgedOrgs += 1;
  }
  return { purgedOrgs };
}

/**
 * Everything that hangs off a project, deleted in the same transaction.
 *
 * It takes the transaction instead of opening its own: `purgeOrg` deletes
 * several projects and the organization in one go, and that has to be atomic.
 * Opening a transaction in here would leave account deletion half done if
 * something failed midway, with the project gone and the organization alive,
 * or the other way round.
 *
 * The list lives HERE, in one place: two copies of it became two different
 * lists on the first new field.
 *
 * Three different things protect the three groups of table, and knowing which
 * group a new table lands in is the whole job:
 *
 * 1. FOREIGN KEY WITH `NO ACTION` (`alerts`, `api_keys`, `budgets`, `deploys`,
 *    `events`, `provider_connections`). Forgetting one here makes the `delete`
 *    on `projects` blow up and the transaction roll back: a loud error, and
 *    nothing half deleted.
 * 2. FOREIGN KEY WITH `ON DELETE CASCADE` (`subscriptions`, `month_closes`,
 *    and `model_prices`, which is also listed explicitly below because only
 *    SOME of its rows belong to the project). These leave on their own and are
 *    absent from the list on purpose. They are safe and they are silent, which
 *    is a bad combination to rely on without a test: see purge.test.ts, where
 *    the seed is required to cover every table the count reads.
 * 3. NO FOREIGN KEY AT ALL (`usage_daily`, `user_daily`,
 *    `imported_usage_daily`). These demand the attention. Forgetting one blows
 *    up nothing: it leaves an orphan rollup pointing at a project that no
 *    longer exists, quietly surviving a deletion request.
 */
export async function purgeProjects(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  projectIds: string[],
): Promise<void> {
  if (projectIds.length === 0) return;
  await tx.delete(alerts).where(inArray(alerts.projectId, projectIds));
  await tx.delete(budgets).where(inArray(budgets.projectId, projectIds));
  await tx.delete(deploys).where(inArray(deploys.projectId, projectIds));
  await tx.delete(events).where(inArray(events.projectId, projectIds));
  await tx.delete(usageDaily).where(inArray(usageDaily.projectId, projectIds));
  await tx.delete(userDaily).where(inArray(userDaily.projectId, projectIds));
  await tx.delete(importedUsageDaily).where(inArray(importedUsageDaily.projectId, projectIds));
  await tx.delete(providerConnections).where(inArray(providerConnections.projectId, projectIds));
  await tx.delete(apiKeys).where(inArray(apiKeys.projectId, projectIds));
  // The customer's NEGOTIATED rate. A null `project_id` is the public catalog,
  // which stays; a filled one is the price that company got from the provider,
  // which is their confidential commercial information. Without this line it
  // would survive a deletion request forever, orphaned, pointing at a project
  // that no longer exists.
  await tx.delete(modelPrices).where(inArray(modelPrices.projectId, projectIds));
  await tx.delete(projects).where(inArray(projects.id, projectIds));
  // `audit_log` is NOT on this list, and the absence is deliberate.
  //
  // Deleting a project is one of the actions the log exists to record. Taking
  // its rows along would destroy precisely the most sought-after entry of all,
  // at the minute it starts to matter: "who deleted the production project?".
  // The log belongs to the ORGANIZATION, not to the project, which is why it
  // outlives its target. `project_id` is left orphaned on purpose, and the
  // project name is already stored in `target` so the screen does not need it.
  //
  // It goes in full in `purgeOrg`, which is the real deletion request.
}

/**
 * Deletes an organization and everything hanging off it, in one transaction.
 *
 * A half purge would leave KEYS THAT STILL AUTHENTICATE in an organization
 * nobody can see any more: data would keep arriving for a customer who no
 * longer exists. Used by both account deletion and organization deletion.
 */
export async function purgeOrg(db: Db, orgId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const projectRows = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.organizationId, orgId));

    await purgeProjects(tx, projectRows.map((p) => p.id));

    // Here it does go: the whole organization is leaving, and the log is its.
    await tx.delete(auditLog).where(eq(auditLog.organizationId, orgId));
    await tx.delete(orgPlans).where(eq(orgPlans.organizationId, orgId));
    await tx.delete(invitation).where(eq(invitation.organizationId, orgId));
    await tx.delete(member).where(eq(member.organizationId, orgId));
    await tx.delete(organization).where(eq(organization.id, orgId));
  });
}
