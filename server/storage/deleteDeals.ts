/**
 * Deleting deals, one way: by hand, in bulk, and with their property. What a
 * deal leaves behind goes with it, and a step added here reaches all three.
 */
import { and, eq, inArray, ne, type SQL } from "drizzle-orm";
import { deals } from "@shared/schema";
import { withTransaction } from "../db";
import { withdrawCommissionOnUndo } from "../services/dealCloseCommission";
import { recordDealTransitionEvidence } from "../services/dealLifecycleEvents";
import { endDealSigning } from "../services/esign/endDealSigning";
import { clock } from "../utils/clock";

/** Delete this organization's deals that `where` names; an already deleted one is left as it is. */
export async function deleteDealsWhere(organizationId: number, where: SQL): Promise<void> {
  const gone = await withTransaction(async (tx) => {
    const rows = await tx.select({ id: deals.id, status: deals.status })
      .from(deals)
      .where(and(eq(deals.organizationId, organizationId), where, ne(deals.status, "deleted")))
      .orderBy(deals.id)
      .for("update");
    if (rows.length === 0) return rows;
    const ids = rows.map((r) => r.id);
    await tx.update(deals)
      .set({ status: "deleted", updatedAt: clock.now() })
      .where(and(eq(deals.organizationId, organizationId), inArray(deals.id, ids)));
    await endDealSigning(tx, organizationId, ids, "deleted");
    return rows;
  });
  // A deleted closed deal is not a sale: its recorded comp is retracted, and so
  // is the commission its close recorded, unless some of it was paid.
  for (const d of gone) {
    if (d.status !== "closed") continue;
    recordDealTransitionEvidence(organizationId, { status: "closed" }, { id: d.id, status: "deleted" });
    // One at a time: an organization's commission records are one list.
    await withdrawCommissionOnUndo(organizationId, d.id);
  }
}
