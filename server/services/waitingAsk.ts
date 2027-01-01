/**
 * The ask already waiting for a tap for exactly this call, if there is one.
 * Asking again hands that one back instead of making a second, so the daily
 * limits don't count it again either.
 */
import { and, eq } from "drizzle-orm";
import { pendingActions, type PendingAction } from "@shared/schema";
import { db } from "../db";
import { actionContentHash } from "../utils/actionContentHash";
import { clock } from "../utils/clock";

export async function waitingAsk(organizationId: number, toolName: string, args: Record<string, unknown>): Promise<PendingAction | null> {
  const now = clock.nowMs();
  const rows = await db
    .select()
    .from(pendingActions)
    .where(
      and(
        eq(pendingActions.organizationId, organizationId),
        eq(pendingActions.toolName, toolName),
        eq(pendingActions.contentHash, actionContentHash(toolName, args)),
        eq(pendingActions.status, "pending"),
      ),
    );
  return rows.find((row) => row.expiresAt && row.expiresAt.getTime() > now) ?? null;
}
