/**
 * Takes a document back from signing: a cancelled assignment's contract, a lease
 * replaced by a corrected one, or any document its sender withdraws.
 *
 * A signing link has no expiry of its own; the document's `expiresAt` is what
 * ends it (server/services/signingTokens.ts), and all of the public signing
 * routes refuse an expired document. Marking a document `cancelled` alone does
 * not stop its links. So a document still out for signature is expired now,
 * which is the existing way a link ends, and one nobody has signed is also
 * filed as `cancelled`.
 *
 * A document that somebody signed keeps its status: what was signed stays on
 * the record, and this never claims to undo it. Nobody is contacted.
 */
import { and, eq, inArray } from "drizzle-orm";
import { generatedDocuments } from "@shared/schema";
import type { PrimaryDb } from "../../db";
import { clock } from "../../utils/clock";

/** `withdrawn`: its links no longer work. `signed`: fully signed, left as it is. `not_out`: it was not out for signature. */
export type WithdrawOutcome = "withdrawn" | "signed" | "not_out";

export async function withdrawFromSigning(
  tx: PrimaryDb,
  organizationId: number,
  documentId: number | null,
): Promise<WithdrawOutcome> {
  if (!documentId) return "not_out";
  const now = clock.now();
  // Each write names the status it read, so a signature landing in between is
  // never overwritten.
  const unsigned = await tx.update(generatedDocuments)
    .set({ status: "cancelled", esignStatus: "cancelled", expiresAt: now, updatedAt: now })
    .where(and(
      eq(generatedDocuments.id, documentId),
      eq(generatedDocuments.organizationId, organizationId),
      eq(generatedDocuments.status, "pending_signature"),
    ))
    .returning({ id: generatedDocuments.id });
  if (unsigned.length > 0) return "withdrawn";
  const partly = await tx.update(generatedDocuments)
    .set({ expiresAt: now, updatedAt: now })
    .where(and(
      eq(generatedDocuments.id, documentId),
      eq(generatedDocuments.organizationId, organizationId),
      eq(generatedDocuments.status, "partially_signed"),
    ))
    .returning({ id: generatedDocuments.id });
  if (partly.length > 0) return "withdrawn";
  const signed = await tx.select({ id: generatedDocuments.id })
    .from(generatedDocuments)
    .where(and(
      eq(generatedDocuments.id, documentId),
      eq(generatedDocuments.organizationId, organizationId),
      inArray(generatedDocuments.status, ["signed", "final"]),
    ));
  return signed.length > 0 ? "signed" : "not_out";
}
