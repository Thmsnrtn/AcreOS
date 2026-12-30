/**
 * DEFECT-0276 (7) — a deal entering escrow records its contract evidence on
 * every path, not on one route.
 *
 * `deal.contract_signed` fired only from `PUT /api/deals/:id`. A move into
 * escrow by the mobile swipe (`POST /api/deals/:id/advance-stage`), the bulk
 * move, a workflow, Pax or a voice-call CRM update emitted nothing, even when
 * a signed purchase agreement sat on the deal. The rule now runs where the
 * status is written: the deal repository's transition hook
 * (`recordDealTransitionEvidence`), which every status write goes through.
 *
 * The evidence rule itself is unchanged (quality directive 2026-09-29: the
 * stage alone is not evidence): a signed document on the deal, else the
 * operator's attestation on that write, else none — and with none the stage
 * still moves, but the event does not fire.
 */
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { db } from "../db";
import { deals, generatedDocuments, properties } from "@shared/schema";
import { emitContractSigned, type ContractSignedEvidence } from "./wholesaleEvents";
import { orgTodayIso } from "../utils/orgToday";

/**
 * The evidence that a deal's purchase agreement was signed: a signed document
 * on the deal (a provider-completed e-sign receipt), else the operator's
 * explicit attestation, else none.
 */
async function contractSignedEvidence(
  orgId: number,
  dealId: number,
  attestedBy: string | null,
): Promise<ContractSignedEvidence | null> {
  const [doc] = await db
    .select({ id: generatedDocuments.id, signedAt: generatedDocuments.signedAt })
    .from(generatedDocuments)
    .where(
      and(
        eq(generatedDocuments.organizationId, orgId),
        eq(generatedDocuments.dealId, dealId),
        // A document is evidence of a signature when it carries one. "final"
        // means finalized for sending, not signed, and admitted every
        // generated-but-unsigned contract (audit of e3debe0).
        or(isNotNull(generatedDocuments.signedAt), eq(generatedDocuments.status, "signed")),
      ),
    )
    // The most recent signature first; Postgres sorts NULL first under a bare
    // DESC, which put an undated "signed" row ahead of a dated one.
    .orderBy(sql`${generatedDocuments.signedAt} desc nulls last`)
    .limit(1);
  if (doc) return { kind: "signed_document", documentId: doc.id, signedAt: doc.signedAt ?? null };
  if (attestedBy) return { kind: "operator_attested", attestedBy };
  return null;
}

/**
 * A deal has just been written into escrow: resolve its evidence and emit
 * `deal.contract_signed` when there is some. Reads the deal back (scoped to
 * its org) so every caller — a full row from `updateDeal` or a partial one
 * from a bulk move — is judged on the same committed row.
 */
export async function recordContractSignedOnEscrowEntry(
  orgId: number,
  beforeStatus: string | null,
  dealId: number,
  attestedBy: string | null,
): Promise<void> {
  const [deal] = await db
    .select()
    .from(deals)
    .where(and(eq(deals.id, dealId), eq(deals.organizationId, orgId)))
    .limit(1);
  if (!deal) return;
  const [property] = deal.propertyId
    ? await db
        .select({ address: properties.address })
        .from(properties)
        .where(and(eq(properties.id, deal.propertyId), eq(properties.organizationId, orgId)))
        .limit(1)
    : [];
  const evidence = await contractSignedEvidence(orgId, dealId, attestedBy);
  emitContractSigned(beforeStatus, { ...deal, status: deal.status ?? "" }, {
    propertyAddress: property?.address ?? null,
    evidence,
    // The signed document's date when there is one; an attestation is made now.
    signedOn: await orgTodayIso(orgId, evidence?.kind === "signed_document" ? evidence.signedAt ?? undefined : undefined),
  });
}
