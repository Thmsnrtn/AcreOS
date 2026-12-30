/**
 * A contract assignment follows the signing state of its own document.
 *
 * ── THE DEFECT THIS EXISTS TO FIX ───────────────────────────────────────────
 * The wholesale walk of 2026-12-03 (docs/evidence/2026-12-03/wholesale-journey-
 * walk.md, step 8) linked assignment 6 to document 2, ran the native signing
 * rail for both signers, and watched the document reach `signed` — while the
 * assignment still read `doc_generated`. Nothing on the rail wrote back to
 * `contract_assignments`. The assignment only became `signed` because the
 * operator PATCHed it by hand, and until then:
 *
 *   - the wholesaler dashboard counted no assignment fee (it sums `signed` rows),
 *   - `recordWholesaleOutcome` refused the exit ("not signed"),
 *   - the `deal.assignment_pending` workflow trigger never fired on dispatch,
 *     because only the operator PATCH emitted it.
 *
 * The operator PATCH remains: an operator can still record a state the rail did
 * not see (a wet-ink assignment, a cancellation). This module only makes the
 * rail's own, evidenced transitions reach the record they belong to.
 *
 * ── WHAT IT WRITES, AND WHAT IT NEVER WRITES ────────────────────────────────
 * Two transitions, each keyed on `generated_document_id` AND the organization:
 *
 *   dispatch   document → pending_signature  ⇒  draft | doc_generated → sent_for_signature
 *   completion document → signed (every roster
 *              signer has a signature row)  ⇒  draft | doc_generated | sent_for_signature → signed
 *
 * A `cancelled` or already-`signed` assignment is never touched, so a rail event
 * cannot resurrect a cancelled assignment or re-stamp a signed one. Completion is
 * called only from the two places that derive `allSigned` from the SIGNATURES
 * table (services/esign/signingProgress.ts), so "signed" here means what it
 * means on the document: every signer on the roster has signed.
 *
 * Each write is a compare-and-set on the status it read, so a concurrent
 * operator PATCH wins rather than being overwritten, and the dispatch transition
 * emits `deal.assignment_pending` exactly as the operator PATCH does — once, on
 * a genuine transition.
 */
import { and, eq } from "drizzle-orm";
import { contractAssignments } from "@shared/schema";
import { nextAssignmentStatus, type DocumentSigningEvent } from "@shared/wholesale/assignmentSigningRule";
import { db } from "../../db";
import { storage } from "../../storage";
import { settleParcelAfterAssignment } from "../../storage/parcelAtClose";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { emitAssignmentPending } from "../wholesaleEvents";

/**
 * Advance every assignment of `organizationId` linked to `documentId` that the
 * event moves. Returns the ids actually advanced. Never throws: the document's
 * own state is already written, and a mirror failure must not turn a recorded
 * signature into a 500 for the counterparty on the public page.
 */
export async function mirrorAssignmentsForDocument(
  organizationId: number,
  documentId: number,
  event: DocumentSigningEvent,
): Promise<number[]> {
  const advanced: number[] = [];
  try {
    const linked = await db
      .select({ id: contractAssignments.id, status: contractAssignments.status })
      .from(contractAssignments)
      .where(
        and(
          eq(contractAssignments.organizationId, organizationId),
          eq(contractAssignments.generatedDocumentId, documentId),
        ),
      );

    for (const row of linked) {
      const next = nextAssignmentStatus(row.status, event);
      if (!next) continue;

      const [updated] = await db
        .update(contractAssignments)
        .set({ status: next, updatedAt: clock.now() })
        .where(
          and(
            eq(contractAssignments.id, row.id),
            eq(contractAssignments.organizationId, organizationId),
            eq(contractAssignments.generatedDocumentId, documentId),
            // compare-and-set: an operator PATCH that landed in between wins
            eq(contractAssignments.status, row.status),
          ),
        )
        .returning();
      if (!updated) continue;
      advanced.push(updated.id);
      // Signed after the deal had closed: the parcel follows (never throws).
      if (next === "signed") await settleParcelAfterAssignment(organizationId, updated.dealId);

      if (event === "dispatched") {
        try {
          const deal = await storage.getDeal(organizationId, updated.dealId);
          const property = deal?.propertyId ? await storage.getProperty(organizationId, deal.propertyId) : null;
          emitAssignmentPending(row.status, updated, {
            propertyAddress: property?.address ?? null,
            state: property?.state ?? null,
          });
        } catch (err) {
          logger.warn("deal.assignment_pending emit from signing rail failed (non-fatal)", {
            metadata: { assignmentId: updated.id, error: err instanceof Error ? err.message : String(err) },
          });
        }
      }
    }

    if (advanced.length > 0) {
      logger.info("Contract assignment advanced by its document's signing state", {
        organizationId,
        documentId,
        event,
        assignmentIds: advanced,
      });
    }
  } catch (err) {
    logger.warn("Assignment signing mirror failed (non-fatal; operator PATCH still available)", {
      metadata: {
        organizationId,
        documentId,
        event,
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }
  return advanced;
}
