import "dotenv/config";
import { createDb, rebuildRollups } from "@kostlens/db";

/**
 * Manual repair for rollup drift:
 *
 *   yarn workspace @kostlens/jobs rebuild-rollups <projectId> <from> <to>
 *   yarn workspace @kostlens/jobs rebuild-rollups 0d8f... 2026-07-01 2026-07-15
 *
 * Recomputes usage_daily/user_daily from the RAW events, so the range must
 * still be inside the plan's retention window: purged days would rebuild
 * to zero and take the surviving rollup with them.
 */
const [projectId, fromDay, toDay] = process.argv.slice(2);

if (!projectId || !fromDay || !toDay) {
  console.error("usage: rebuild-rollups <projectId> <fromDay YYYY-MM-DD> <toDay YYYY-MM-DD>");
  process.exit(2);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const db = createDb(databaseUrl);

try {
  const result = await rebuildRollups(db, projectId, fromDay, toDay);
  console.log(
    `rebuilt ${result.fromDay}..${result.toDay} for ${projectId}: ` +
      `${result.usageRows} usage row(s), ${result.userRows} user row(s), ` +
      `${result.events} event(s)`,
  );
  process.exit(0);
} catch (error) {
  console.error("rebuild failed:", error instanceof Error ? error.message : error);
  process.exit(1);
}
