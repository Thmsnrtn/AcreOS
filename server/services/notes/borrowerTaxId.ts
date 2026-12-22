/**
 * The tax id of the borrower on a serviced loan. Form 1098 needs it, and no
 * screen could record one: only a purchased note's payer had an editor.
 *
 * It lives where the 1098 generator already reads it, `leads.tax_id`, sealed by
 * the fieldEncryption envelope like every other tax identifier in the product.
 * That column is a registered secret (utils/secretColumns.ts), so no response
 * carries it; the privacy export says only that one is on file; erasure clears
 * it. The value is never logged and never put in an error. The audit entry
 * records that it changed, not what it is.
 */
import { and, eq } from "drizzle-orm";
import { leads, notes } from "@shared/schema";
import { maskTaxId, type TaxIdType } from "@shared/taxIdentity";
import { db } from "../../db";
import { storage } from "../../storage";
import { clock } from "../../utils/clock";
import { encrypt } from "../fieldEncryption";

export async function recordBorrowerTaxId(input: {
  organizationId: number;
  noteId: number;
  taxId: string;
  taxIdType: TaxIdType;
  userId: string | null;
}): Promise<{ masked: string } | "note_not_found" | "no_borrower"> {
  const { organizationId, noteId, taxId, taxIdType, userId } = input;
  const [note] = await db
    .select({ borrowerId: notes.borrowerId })
    .from(notes)
    // Deleted loans included: interest received on one still needs its form,
    // so it is on the lender's list and must be completable from there.
    .where(and(eq(notes.id, noteId), eq(notes.organizationId, organizationId)))
    .limit(1);
  if (!note) return "note_not_found";
  if (!note.borrowerId) return "no_borrower";

  const updated = await db
    .update(leads)
    .set({ taxId: encrypt(taxId), taxIdType, updatedAt: clock.now() })
    .where(and(eq(leads.id, note.borrowerId), eq(leads.organizationId, organizationId)))
    .returning({ id: leads.id });
  if (updated.length === 0) return "no_borrower";

  await storage.createAuditLogEntry({
    organizationId,
    userId,
    action: "update",
    entityType: "borrower_tax_identity",
    entityId: note.borrowerId,
    changes: { fields: ["taxId", "taxIdType"] },
    metadata: { noteId, taxIdType },
  });
  return { masked: maskTaxId(taxId) };
}
