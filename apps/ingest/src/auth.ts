import { createHash } from "node:crypto";
import { isNull, and, eq } from "drizzle-orm";
import { apiKeys, type Db } from "@kostlens/db";

export interface AuthedKey {
  apiKeyId: string;
  projectId: string;
}

export function hashIngestKey(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex");
}

/** Resolves a Bearer ingest key to its project. Returns null when invalid/revoked. */
export async function authenticateIngestKey(db: Db, plaintext: string): Promise<AuthedKey | null> {
  const hash = hashIngestKey(plaintext);
  const rows = await db
    .select({ apiKeyId: apiKeys.id, projectId: apiKeys.projectId })
    .from(apiKeys)
    .where(and(eq(apiKeys.keyHash, hash), isNull(apiKeys.revokedAt)))
    .limit(1);
  return rows[0] ?? null;
}
