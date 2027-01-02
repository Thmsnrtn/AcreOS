/**
 * What closing a deal did to its parcel, kept so that it can be taken back.
 *
 * Closing an acquisition moves the parcel's status and fills a blank purchase
 * price and date (dealRepo); closing a sale marks it sold and fills a blank
 * sold price and date (saleAtClose). Two later events prove that wrong: a bulk close is
 * undone, and an assignment is signed after the deal was already closed. Both
 * used to leave the parcel "owned", at a price nobody paid.
 *
 * Each change is written to the audit log beside it (`entityType: "property"`,
 * `metadata.settledByDeal`), and only what is recorded there is ever put back,
 * field by field, and only while the field still holds what the close wrote. A
 * parcel somebody edited since, or one closed before this record existed, is
 * left as it is: the deal page says so and names the correction.
 */
import { and, asc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { db, withTransaction, type PrimaryDb } from "../db";
import { auditLog, deals, doubleCloseDeals, properties } from "@shared/schema";
import { CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { chainAndInsertAuditLog } from "../utils/auditLogChain";
import { contractWasAssignedAway, dealsAssignedAway } from "./assignedAway";

/** `closed` starts a deal's record; `filled` adds to it; `assigned` and `undone` say it was put right. */
type ParcelEvent = "closed" | "filled" | "assigned" | "undone";

/** The parcel fields a close writes. Dates travel as ISO text, as JSON stores them. */
export interface ParcelFields {
  status?: string | null;
  purchasePrice?: string | null; purchaseDate?: string | null;
  soldPrice?: string | null; soldDate?: string | null;
}

interface ParcelChange { event: ParcelEvent; dealId: number; before: ParcelFields; after: ParcelFields }

export async function record(tx: PrimaryDb, organizationId: number, propertyId: number, change: ParcelChange): Promise<void> {
  await chainAndInsertAuditLog({
    organizationId,
    userId: null,
    action: "update",
    entityType: "property",
    entityId: propertyId,
    changes: { before: change.before, after: change.after, fields: Object.keys(change.after) },
    metadata: { settledByDeal: change.dealId, event: change.event },
  }, tx);
}

/** Record what a close wrote. The deal is already closed, so a failure is logged and the close stands. */
export async function recordParcelChange(organizationId: number, propertyId: number, change: ParcelChange): Promise<void> {
  try {
    await record(db, organizationId, propertyId, change);
  } catch (err) {
    logger.warn(`[parcelAtClose] could not record what closing deal ${change.dealId} did to property ${propertyId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The deal's changes to this parcel since its last close, as one: where each field started and where it ended. */
export async function changeSinceClose(
  organizationId: number, propertyId: number, dealId: number, reader: Pick<PrimaryDb, "select"> = db,
): Promise<{ before: ParcelFields; after: ParcelFields } | null> {
  const rows = await reader
    .select({ changes: auditLog.changes, metadata: auditLog.metadata })
    .from(auditLog)
    .where(and(
      eq(auditLog.organizationId, organizationId),
      eq(auditLog.entityType, "property"),
      eq(auditLog.entityId, propertyId),
      sql`${auditLog.metadata}->>'settledByDeal' = ${String(dealId)}`,
    ))
    .orderBy(asc(auditLog.id));
  let since: { before: ParcelFields; after: ParcelFields } | null = null;
  for (const row of rows) {
    if (row.metadata?.event === "closed" || !since) since = { before: {}, after: {} };
    // The first start of a field is kept; its last value wins.
    since = {
      before: { ...row.changes?.before, ...since.before },
      after: { ...since.after, ...row.changes?.after },
    };
  }
  return since;
}

export const samePrice = (a: string | null, b: string | null | undefined) => a !== null && b != null && Number(a) === Number(b);
export const sameDate = (a: Date | null, b: string | null | undefined) => a !== null && b != null && a.getTime() === new Date(b).getTime();

type DealKind = "acquisition" | "disposition";

/** Another deal bought (or sold) this same parcel, so what this deal's close wrote is true anyway. */
async function settledByAnotherDeal(organizationId: number, propertyId: number, dealId: number, kind: DealKind): Promise<boolean> {
  const others = await db
    .select({ id: deals.id, propertyId: deals.propertyId })
    .from(deals)
    .where(and(
      eq(deals.organizationId, organizationId),
      eq(deals.propertyId, propertyId),
      eq(deals.type, kind),
      inArray(deals.status, [...CLOSED_DEAL_STATUSES]),
      ne(deals.id, dealId),
    ));
  return (await dealsAssignedAway(organizationId, others)).size < others.length;
}

/**
 * Put back what the close wrote and nobody changed since. `statusFor` answers
 * the status to put back, given the parcel's current one and the blank or kept
 * purchase date, or null to leave it.
 */
async function putBack(
  organizationId: number,
  propertyId: number,
  dealId: number,
  kind: DealKind,
  event: "assigned" | "undone",
  statusFor: (status: string, purchaseDate: Date | null, close: { before: ParcelFields; after: ParcelFields }) => string | null,
): Promise<void> {
  const close = await changeSinceClose(organizationId, propertyId, dealId);
  if (!close) return;
  const held = await settledByAnotherDeal(organizationId, propertyId, dealId, kind);
  const movedTo = await withTransaction(async (tx) => {
    const [now] = await tx
      .select({
        status: properties.status, purchasePrice: properties.purchasePrice, purchaseDate: properties.purchaseDate,
        soldPrice: properties.soldPrice, soldDate: properties.soldDate,
      })
      .from(properties)
      .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId)))
      .for("update");
    if (!now) return null;
    const before: ParcelFields = {};
    const after: ParcelFields = {};
    if (!held) {
      // The close fills a price or date only where it was blank, so blank is what goes back.
      if (samePrice(now.purchasePrice, close.after.purchasePrice)) { before.purchasePrice = now.purchasePrice; after.purchasePrice = null; }
      if (sameDate(now.purchaseDate, close.after.purchaseDate)) { before.purchaseDate = now.purchaseDate!.toISOString(); after.purchaseDate = null; }
      if (samePrice(now.soldPrice, close.after.soldPrice)) { before.soldPrice = now.soldPrice; after.soldPrice = null; }
      if (sameDate(now.soldDate, close.after.soldDate)) { before.soldDate = now.soldDate!.toISOString(); after.soldDate = null; }
      const date = "purchaseDate" in after ? null : now.purchaseDate;
      const status = now.status === close.after.status ? statusFor(now.status, date, close) : null;
      if (status && status !== now.status) { before.status = now.status; after.status = status; }
    }
    if (Object.keys(after).length > 0) {
      await tx.update(properties)
        // An undefined field is not written.
        .set({
          status: after.status ?? undefined,
          purchasePrice: "purchasePrice" in after ? null : undefined,
          purchaseDate: "purchaseDate" in after ? null : undefined,
          soldPrice: "soldPrice" in after ? null : undefined,
          soldDate: "soldDate" in after ? null : undefined,
          updatedAt: clock.now(),
        })
        .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId)));
    }
    await record(tx, organizationId, propertyId, { event, dealId, before, after });
    return after.status ?? null;
  });
  if (!movedTo) return;
  const { withdrawListingsForUnheldProperty } = await import("../services/listingWithdrawal");
  await withdrawListingsForUnheldProperty(organizationId, propertyId, movedTo);
}

/**
 * An assignment reached `signed` on a deal that had already closed: the buyer
 * took title, so the parcel goes where it would have gone had the assignment
 * been signed first (`settlePropertyOnAcquisitionClose`). Never throws: the
 * signature is recorded, and must not answer the signer with a failure.
 */
export async function settleParcelAfterAssignment(organizationId: number, dealId: number): Promise<void> {
  try {
    const [deal] = await db
      .select({ propertyId: deals.propertyId, type: deals.type, createdAt: deals.createdAt })
      .from(deals)
      .where(and(eq(deals.organizationId, organizationId), eq(deals.id, dealId), inArray(deals.type, ["acquisition", "disposition"]), eq(deals.status, "closed")));
    if (!deal?.propertyId) return;
    if (!(await contractWasAssignedAway(organizationId, dealId, deal.propertyId))) return;
    // Bought first, with the assignment written up afterwards: a double close
    // whose first side closed on this deal is a purchase whenever it closed.
    const [bought] = await db
      .select({ id: doubleCloseDeals.id })
      .from(doubleCloseDeals)
      .where(and(
        eq(doubleCloseDeals.organizationId, organizationId),
        eq(doubleCloseDeals.propertyId, deal.propertyId),
        inArray(doubleCloseDeals.status, ["a_side_closed", "both_closed"]),
        deal.createdAt ? gte(doubleCloseDeals.updatedAt, deal.createdAt) : undefined,
      ))
      .limit(1);
    if (bought) return;
    // The assignment was written on the sale: the property was never theirs to sell.
    if (deal.type === "disposition") {
      await putBack(organizationId, deal.propertyId, dealId, "disposition", "assigned", (_status, _date, close) => close.before.status ?? null);
      return;
    }
    await putBack(organizationId, deal.propertyId, dealId, "acquisition", "assigned", (status, purchaseDate, close) => {
      if (status === "owned") return close.before.status === "owned" ? null : "prospect";
      return status === "listed" && purchaseDate === null ? "prospect" : null;
    });
  } catch (err) {
    logger.warn(`[parcelAtClose] deal ${dealId} was assigned after it closed; its parcel was not corrected: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A bulk close was undone: the parcel goes back to what it was before the close. Never throws: the deal is already back. */
export async function restoreParcelAfterUndo(organizationId: number, dealId: number, propertyId: number | null): Promise<void> {
  if (!propertyId) return;
  try {
    const [deal] = await db.select({ type: deals.type }).from(deals).where(and(eq(deals.organizationId, organizationId), eq(deals.id, dealId)));
    if (!deal) return;
    await putBack(organizationId, propertyId, dealId, deal.type === "disposition" ? "disposition" : "acquisition", "undone", (_status, _date, close) => close.before.status ?? null);
  } catch (err) {
    logger.warn(`[parcelAtClose] undoing the close of deal ${dealId} did not restore property ${propertyId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
