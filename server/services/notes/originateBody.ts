/**
 * Request contract for POST /api/notes/:id/originate.
 *
 * The attestor of an ability-to-repay determination is the signed-in operator,
 * taken from the session by the route. It is NOT a request field: this schema
 * has no `attestedBy` / `attestedByUserId`, and zod strips unknown keys, so a
 * client that sends them cannot choose who certified the determination - and a
 * client that (correctly) omits them is not refused. The attestation text is
 * the operator's own acknowledgement and stays a request field.
 */
import { z } from "zod";

const atrExemptionSchema = z.enum(["raw_land", "business_purpose", "commercial_borrower"]);
const atrVerificationDocumentSchema = z.object({
  factor: z.string().min(1),
  documentType: z.enum([
    "w2",
    "tax_return",
    "bank_statement",
    "pay_stub",
    "voe",
    "credit_report",
    "other",
  ]),
  receivedDate: z.string().min(1),
  storedAt: z.string().optional(),
});
const atrDeterminationPayloadSchema = z.object({
  currentOrReasonablyExpectedIncomeCents: z.number().int(),
  currentEmploymentStatus: z.string().min(1),
  monthlyMortgagePaymentCents: z.number().int(),
  monthlyPaymentSimultaneousLoansCents: z.number().int(),
  monthlyPaymentMortgageRelatedObligationsCents: z.number().int(),
  currentDebtObligationsAlimonyChildSupportCents: z.number().int(),
  monthlyDtiOrResidualIncomeCents: z.number().int(),
  creditHistorySummary: z.string().min(1),
  verificationDocuments: z.array(atrVerificationDocumentSchema),
  qmClassification: z
    .enum(["general_qm", "small_creditor_qm", "seasoned_qm", "non_qm"])
    .nullable(),
  // attestedBy / attestedByUserId are deliberately NOT part of the request
  // contract: the handler takes the attestor from the signed-in session.
  // z.object strips unknown keys, so a client that still sends them cannot
  // choose who certified the determination.
  attestationText: z.string().min(1),
});
export const originateBodySchema = z
  .object({
    atrDetermination: atrDeterminationPayloadSchema.optional(),
    atrExemptionCode: atrExemptionSchema.optional(),
  })
  .refine(
    (v) => !!v.atrDetermination !== !!v.atrExemptionCode,
    "Provide exactly one of atrDetermination or atrExemptionCode",
  );
