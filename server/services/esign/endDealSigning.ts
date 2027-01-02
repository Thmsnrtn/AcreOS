/**
 * A deal called off takes its unsigned documents with it. A signing link works
 * for thirty days and the signing page asks only the document, so without this
 * a seller could open last week's link and sign a purchase offer on a deal that
 * was cancelled or deleted since.
 *
 * Runs on the transaction that cancels or deletes the deal, so neither can
 * happen without the other. What was signed stays signed (withdrawFromSigning),
 * and nobody is contacted.
 */
import { and, count, eq, gt, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { activityEvents, contractAssignments, generatedDocuments } from "@shared/schema";
import type { PrimaryDb } from "../../db";
import { clock } from "../../utils/clock";
import { withdrawFromSigning } from "./withdrawFromSigning";

/** An assignment not yet signed by everyone: its contract is what was withdrawn. */
const ASSIGNMENT_STILL_OPEN = ["draft", "doc_generated", "sent_for_signature"] as const;
const OUT_FOR_SIGNATURE = ["pending_signature", "partially_signed"] as const;

/** How many documents somebody could still sign, of the ones `endDealSigning` below withdraws when these deals are called off. */
export async function documentsOutOnDeals(tx: PrimaryDb, organizationId: number, dealIds: readonly number[]): Promise<number> {
  if (dealIds.length === 0) return 0;
  const ofAssignments = tx.select({ id: contractAssignments.generatedDocumentId })
    .from(contractAssignments)
    .where(and(
      eq(contractAssignments.organizationId, organizationId),
      inArray(contractAssignments.dealId, [...dealIds]),
      inArray(contractAssignments.status, [...ASSIGNMENT_STILL_OPEN]),
    ));
  const [{ n }] = await tx.select({ n: count() })
    .from(generatedDocuments)
    .where(and(
      eq(generatedDocuments.organizationId, organizationId),
      inArray(generatedDocuments.status, [...OUT_FOR_SIGNATURE]),
      // One withdrawn after a first signature keeps its status; its expiry says it is over.
      or(isNull(generatedDocuments.expiresAt), gt(generatedDocuments.expiresAt, clock.now())),
      or(inArray(generatedDocuments.dealId, [...dealIds]), inArray(generatedDocuments.id, ofAssignments)),
    ));
  return Number(n);
}

export async function endDealSigning(
  tx: PrimaryDb,
  organizationId: number,
  dealIds: readonly number[],
  because: "cancelled" | "deleted",
): Promise<void> {
  if (dealIds.length === 0) return;
  const ofDeals = await tx.select({ id: generatedDocuments.id, dealId: generatedDocuments.dealId })
    .from(generatedDocuments)
    .where(and(
      eq(generatedDocuments.organizationId, organizationId),
      inArray(generatedDocuments.dealId, [...dealIds]),
      inArray(generatedDocuments.status, [...OUT_FOR_SIGNATURE]),
    ));
  // An assignment names its contract itself; the document need not name the deal.
  const ofAssignments = await tx.select({ id: contractAssignments.generatedDocumentId, dealId: contractAssignments.dealId })
    .from(contractAssignments)
    .where(and(
      eq(contractAssignments.organizationId, organizationId),
      inArray(contractAssignments.dealId, [...dealIds]),
      inArray(contractAssignments.status, [...ASSIGNMENT_STILL_OPEN]),
      isNotNull(contractAssignments.generatedDocumentId),
    ));
  const dealOf = new Map([...ofAssignments, ...ofDeals].map((d) => [d.id, d.dealId]));
  const withdrawn = new Map<number, number>();
  const documentIds: number[] = [];
  for (const [documentId, dealId] of dealOf) {
    if (documentId === null || dealId === null) continue;
    if ((await withdrawFromSigning(tx, organizationId, documentId)) !== "withdrawn") continue;
    documentIds.push(documentId);
    withdrawn.set(dealId, (withdrawn.get(dealId) ?? 0) + 1);
  }
  if (documentIds.length === 0) return;

  // An assignment whose contract can't be signed any more is cancelled with it,
  // as cancelling the assignment itself does.
  await tx.update(contractAssignments)
    .set({ status: "cancelled", updatedAt: clock.now() })
    .where(and(
      eq(contractAssignments.organizationId, organizationId),
      inArray(contractAssignments.dealId, [...dealIds]),
      inArray(contractAssignments.generatedDocumentId, documentIds),
      inArray(contractAssignments.status, [...ASSIGNMENT_STILL_OPEN]),
    ));
  await tx.insert(activityEvents).values([...withdrawn].map(([dealId, n]) => ({
    organizationId,
    entityType: "deal",
    entityId: dealId,
    eventType: "stage_changed",
    description: `${n === 1 ? "1 document was" : `${n} documents were`} withdrawn from signing because this deal was ${because}. The signing links no longer work.`,
    metadata: { newStage: because },
  })));
}
