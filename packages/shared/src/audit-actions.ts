/**
 * The actions worth recording, and the vocabulary THREE sides now share.
 *
 * It started in the database package, because two sides WRITE here: the API
 * records projects, keys, rates and budgets, and the auth package records who
 * joined and who left. It moved here on 06/08/2026, when a third side started
 * READING it: the Activity Log screen turns each one into a sentence, and the
 * web bundle cannot import the database package.
 *
 * The reason for moving rather than copying is the reason the list was closed
 * in the first place. Two copies become two different lists on the first new
 * item, and the screen reads only one of them. That is not hypothetical: it is
 * exactly what happened to `month.closed`, which was added to the writing side
 * on 05/08 and reached production with no sentence on the reading side, so the
 * single most consequential row in the log rendered as `month.closed 2026-07`.
 *
 * The list is closed on purpose: a free-form string becomes "project_deleted"
 * in one place and "delete_project" in another, and then the screen has to
 * guess. Every entry here changes what the company SEES or who can send data,
 * which is the criterion. Reads are excluded: opening a report changes nothing
 * for anyone.
 */
export type AuditAction =
  | "project.created"
  | "project.renamed"
  | "project.deleted"
  | "key.created"
  | "key.renamed"
  | "key.revoked"
  | "connection.created"
  | "connection.deleted"
  | "budget.set"
  | "budget.removed"
  | "price.overridden"
  | "price.override_removed"
  | "notifications.changed"
  | "usage.imported"
  // Removing usage is the only action here that destroys measured spend rather
  // than changing how it is read, so the row saying who did it and over which
  // range is the only record that the number used to be different.
  | "usage.removed"
  // A declared flat subscription changes how every cost figure on the Overview
  // should be read, so who declared it belongs in the same log as who moved a
  // budget or a negotiated rate.
  | "subscription.added"
  | "subscription.removed"
  // Team. These are the only ones that answer "who let this person into our
  // account?", which is the first security question any company asks.
  | "member.invited"
  | "member.joined"
  | "member.removed"
  | "member.role_changed"
  // Leaving on your own is a different action from being removed, and the
  // distinction matters: an investigation that reads "left" knows nobody on
  // the inside decided it, and does not go looking for an author who never
  // existed.
  | "member.left"
  // Signing off a month is the most consequential thing anyone does with these
  // numbers: it is the moment a figure leaves this product and enters the
  // company's books. If the figure later moves, the first question is who
  // approved which version, and this is the only row that answers it.
  | "month.closed";
