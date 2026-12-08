/**
 * The creative-finance terms form (engine `creative_finance_terms`).
 * Conventions: shared/economics/engineFields.ts.
 *
 * Every field is required, because the engine assumes none of them: a rate,
 * term or balance filled in by the platform would be an invented fact about
 * someone else's loan. The wrap terms are the operator's proposal. The
 * subject-to figures describe the existing loan AS THE OPERATOR STATES IT —
 * AcreOS has not checked them against a servicer or the note, and the
 * decision route records each one with origin "user".
 *
 * The keys are the engine's input keys verbatim, which are also the keys of
 * the decision route's `terms` object (POST /api/creative-finance/decide).
 */
import type { EngineField } from "../engineFields";

export const CREATIVE_FINANCE_TERMS_FIELDS: readonly EngineField[] = [
  { key: "wrapPriceCents", label: "Wrap sale price ($)", unit: "cents", min: 1, hint: "The price you are selling at on the wrap — your proposal." },
  { key: "downPaymentCents", label: "Buyer's down payment ($)", unit: "cents", min: 0, hint: "Must be below the wrap price; the rest is the wrap loan you carry." },
  { key: "wrapRatePct", label: "Wrap interest rate (%)", unit: "percent", min: 0, max: 100 },
  { key: "wrapTermMonths", label: "Wrap amortization (months)", unit: "months", min: 1, max: 1200 },
  { key: "balloonMonths", label: "Balloon due at month", unit: "months", min: 1, max: 1200, hint: "Every figure runs to this month. It must fall within both loans' terms." },
  { key: "subjectToBalanceCents", label: "Existing loan balance ($, as you state it)", unit: "cents", min: 1, hint: "A fact about the underlying loan, recorded as your statement — not verified against the servicer." },
  { key: "subjectToPaymentCents", label: "Existing loan monthly payment ($, as you state it)", unit: "cents", min: 1 },
  { key: "subjectToRatePct", label: "Existing loan rate (%, as you state it)", unit: "percent", min: 0, max: 100 },
  { key: "subjectToTermMonths", label: "Existing loan remaining term (months, as you state it)", unit: "months", min: 1, max: 1200 },
];
