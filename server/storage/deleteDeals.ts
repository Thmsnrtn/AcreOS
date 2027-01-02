/**
 * Deleting deals, one way: by hand, in bulk, and with their property. What a
 * deal leaves behind goes with it, and a step added here reaches all three.
 */
import { and, eq, inArray, ne, type SQL } from "drizzle-orm";
import { deals, properties, rehabs } from "@shared/schema";
import { CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import type { DealsGoing } from "@shared/property/dealsGoing";
import { db, withTransaction, type PrimaryDb } from "../db";
import { withdrawCommissionOnUndo } from "../services/dealCloseCommission";
import { recordDealTransitionEvidence } from "../services/dealLifecycleEvents";
import { documentsOutOnDeals, endDealSigning } from "../services/esign/endDealSigning";
import { clock } from "../utils/clock";
import { currentRehab } from "./liveRehabs";

/** What goes with a property is no longer what the person was shown, so nothing was deleted. */
export class DealsGoingChanged extends Error {
  constructor(readonly now: DealsGoing) {
    super("What goes with it has changed, so nothing was deleted. Look at what goes with it now, then decide.");
    this.name = "DealsGoingChanged";
  }
}

/** This organization's deals that `where` names and a delete would take. */
const dealsNamed = (tx: PrimaryDb, organizationId: number, where: SQL) =>
  tx.select({ id: deals.id, status: deals.status })
    .from(deals)
    .where(and(eq(deals.organizationId, organizationId), where, ne(deals.status, "deleted")))
    .orderBy(deals.id);

const tallyOf = async (tx: PrimaryDb, organizationId: number, propertyIds: number[], rows: ReadonlyArray<{ id: number; status: string }>): Promise<DealsGoing> => ({
  deals: rows.length,
  closed: rows.filter((r) => (CLOSED_DEAL_STATUSES as readonly string[]).includes(r.status)).length,
  documentsOut: await documentsOutOnDeals(tx, organizationId, rows.map((r) => r.id)),
  // Nothing is done to the project: it leaves the list because its property does.
  rehabs: (await tx.select({ id: rehabs.id }).from(rehabs)
    .where(and(eq(rehabs.organizationId, organizationId), inArray(rehabs.propertyId, propertyIds), currentRehab(organizationId)))).length,
});

/** What deleting these properties takes with them. One already deleted, or not this organization's, adds nothing. */
export async function dealsGoingWith(organizationId: number, propertyIds: number[]): Promise<DealsGoing> {
  const live = db.select({ id: properties.id }).from(properties)
    .where(and(eq(properties.organizationId, organizationId), inArray(properties.id, propertyIds), ne(properties.status, "deleted")));
  return tallyOf(db, organizationId, propertyIds, await dealsNamed(db, organizationId, inArray(deals.propertyId, live)));
}

/**
 * Delete these properties and their deals, in one save. With `shown`, only when
 * that is still what goes with them: the properties are locked first, so no
 * deal or rehab can be added to one between the count and the delete. Their listings
 * come down once that is saved.
 */
export async function deletePropertiesAndDeals(organizationId: number, propertyIds: number[], shown?: DealsGoing): Promise<void> {
  const onThem = inArray(deals.propertyId, propertyIds);
  await deleteDealsWhere(organizationId, onThem, async (tx) => {
    // Deals before properties, the order closing a deal locks them in.
    await dealsNamed(tx, organizationId, onThem).for("update");
    await tx.select({ id: properties.id }).from(properties)
      .where(and(eq(properties.organizationId, organizationId), inArray(properties.id, propertyIds)))
      .orderBy(properties.id).for("update");
    if (shown) {
      const now = await tallyOf(tx, organizationId, propertyIds, await dealsNamed(tx, organizationId, onThem));
      if (now.deals !== shown.deals || now.closed !== shown.closed || now.documentsOut !== shown.documentsOut || now.rehabs !== shown.rehabs) throw new DealsGoingChanged(now);
    }
    await tx.update(properties)
      .set({ status: "deleted", updatedAt: clock.now() })
      .where(and(eq(properties.organizationId, organizationId), inArray(properties.id, propertyIds)));
  });
  const { withdrawListingsForUnheldProperty } = await import("../services/listingWithdrawal");
  for (const id of propertyIds) await withdrawListingsForUnheldProperty(organizationId, id, "deleted");
}

/** Delete this organization's deals that `where` names; an already deleted one is left as it is. `first` runs in the same save. */
export async function deleteDealsWhere(organizationId: number, where: SQL, first?: (tx: PrimaryDb) => Promise<void>): Promise<void> {
  const gone = await withTransaction(async (tx) => {
    await first?.(tx);
    const rows = await dealsNamed(tx, organizationId, where).for("update");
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
