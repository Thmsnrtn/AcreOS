/**
 * Deleting a rehab project made by mistake.
 *
 * Only one with nothing real on it: money spent or agreed, a draw the lender
 * paid, a payment to a contractor, a change order, an accepted bid or a
 * recorded sale keeps it. What it owns goes with it in one save; its own row
 * stays, marked deleted (./liveRehabs.ts says why).
 */
import { and, count, eq, inArray, or } from "drizzle-orm";
import {
  bidEstimates, constructionDraws, contractorPayments, notifications, rehabChangeOrders,
  rehabHoldingCostEntries, rehabLineItems, rehabPhotos, rehabs, rehabStatusTransitions, tasks,
} from "@shared/schema";
import { rehabKeptBy, type RehabRecords } from "@shared/rehab/deleteProject";
import { withTransaction } from "../db";
import { deleteOrgObject } from "../services/documentStore";
import { chainAndInsertAuditLog } from "../utils/auditLogChain";
import { clock } from "../utils/clock";
import { liveRehab } from "./liveRehabs";

/** `kept` says why it stays; null when there is no such project. */
export async function deleteRehab(organizationId: number, userId: string, rehabId: string): Promise<{ kept: string | null } | null> {
  return withTransaction(async (tx) => {
    // Locked first: a new line, draw, bid, payment or order waits for this row,
    // and so does accepting a bid. The ones already there are locked as read.
    const [rehab] = await tx.select().from(rehabs)
      .where(and(eq(rehabs.id, rehabId), eq(rehabs.organizationId, organizationId), liveRehab())).for("update");
    if (!rehab) return null;
    const lines = await tx.select().from(rehabLineItems)
      .where(and(eq(rehabLineItems.rehabId, rehab.id), eq(rehabLineItems.organizationId, organizationId))).for("update");
    const draws = await tx.select().from(constructionDraws)
      .where(and(eq(constructionDraws.rehabId, rehab.id), eq(constructionDraws.organizationId, organizationId))).for("update");
    const bids = await tx.select().from(bidEstimates)
      .where(and(eq(bidEstimates.rehabId, rehab.id), eq(bidEstimates.organizationId, organizationId))).for("update");
    const [holding] = await tx.select({ n: count() }).from(rehabHoldingCostEntries)
      .where(and(eq(rehabHoldingCostEntries.rehabId, rehab.id), eq(rehabHoldingCostEntries.organizationId, organizationId)));
    const [orders] = await tx.select({ n: count() }).from(rehabChangeOrders)
      .where(and(eq(rehabChangeOrders.rehabId, rehab.id), eq(rehabChangeOrders.organizationId, organizationId)));
    // A payment can name the line and not the project.
    const [payments] = await tx.select({ n: count() }).from(contractorPayments)
      .where(and(eq(contractorPayments.organizationId, organizationId), or(
        eq(contractorPayments.rehabId, rehab.id),
        lines.length > 0 ? inArray(contractorPayments.rehabLineItemId, lines.map((l) => l.id)) : undefined,
      )));

    const records: RehabRecords = {
      linesSpent: lines.filter((l) => l.spentCents !== 0).length,
      linesCommitted: lines.filter((l) => l.committedCents !== 0).length,
      holdingCosts: Number(holding.n),
      closingCosts: (rehab.purchaseClosingCents ?? 0) !== 0,
      fundedDraws: draws.filter((d) => d.status === "funded" || d.fundedAt !== null).length,
      contractorPayments: Number(payments.n),
      changeOrders: Number(orders.n),
      acceptedBids: bids.filter((b) => b.isAccepted).length,
      sale: rehab.realizedRecordedAt !== null,
    };
    const kept = rehabKeptBy(records, rehab.status);
    if (kept) return { kept };

    const photos = await tx.delete(rehabPhotos)
      .where(and(eq(rehabPhotos.rehabId, rehab.id), eq(rehabPhotos.organizationId, organizationId)))
      .returning({ s3Key: rehabPhotos.s3Key });
    await tx.delete(constructionDraws)
      .where(and(eq(constructionDraws.rehabId, rehab.id), eq(constructionDraws.organizationId, organizationId)));
    await tx.delete(bidEstimates)
      .where(and(eq(bidEstimates.rehabId, rehab.id), eq(bidEstimates.organizationId, organizationId)));
    await tx.delete(rehabLineItems)
      .where(and(eq(rehabLineItems.rehabId, rehab.id), eq(rehabLineItems.organizationId, organizationId)));
    // Automations file a project's tasks and notices under its property's number (emitRehabEvent).
    await tx.delete(tasks)
      .where(and(eq(tasks.organizationId, organizationId), eq(tasks.entityType, "rehab"), eq(tasks.entityId, rehab.propertyId)));
    await tx.delete(notifications)
      .where(and(eq(notifications.organizationId, organizationId), eq(notifications.entityType, "rehab"), eq(notifications.entityId, rehab.propertyId)));
    await tx.update(rehabs).set({ status: "deleted", updatedAt: clock.now() })
      .where(and(eq(rehabs.id, rehab.id), eq(rehabs.organizationId, organizationId)));
    await tx.insert(rehabStatusTransitions).values({
      organizationId, rehabId: rehab.id, fromStatus: rehab.status, toStatus: "deleted", recordedBy: userId,
    });
    await chainAndInsertAuditLog({
      organizationId, userId, action: "delete", entityType: "rehab",
      changes: { before: { ...rehab, lines, draws, bids } }, metadata: { rehabId: rehab.id, propertyId: rehab.propertyId, photos: photos.length },
    }, tx);
    // Last, as a stored file can't be put back: one that can't be deleted keeps
    // the project, and trying again is safe. A record from before photos were
    // stored has no file.
    for (const { s3Key } of photos) if (s3Key.startsWith("s3://")) await deleteOrgObject(organizationId, s3Key);
    return { kept: null };
  });
}
