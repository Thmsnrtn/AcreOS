/**
 * The multifamily NOI form (engine `multifamily_noi`).
 * Conventions: shared/economics/engineFields.ts.
 *
 * Only OPERATOR inputs live here. The engine's measured operating-expense
 * inputs (`measuredOpExRowCount`, `measuredOpExMonthsCovered`,
 * `measuredOpExMonthlyCents`) are deliberately NOT fields: they are derived
 * server-side from the property's expense records — by the decision route
 * when recording, and by the desk's own preview endpoint while typing — so
 * a number the operator typed can never pose as a measurement. With no
 * measured expenses and no ratio of the operator's own, a residential
 * building falls back to the platform's stated rule of thumb and a
 * commercial one returns no NOI; the desk shows which happened.
 */
import type { EngineField } from "../engineFields";

export const MULTIFAMILY_NOI_FIELDS: readonly EngineField[] = [
  { key: "monthlyRentCollectedCents", label: "Rent collected ($/month)", unit: "cents", min: 0, hint: "What the building actually collects in a month — collected, not scheduled or asking rent." },
  { key: "valuationCents", label: "Valuation ($)", unit: "cents", min: 1, hint: "The value the cap rate and rent multiplier are measured against. What kind of value it is goes in the next field — the basis is part of the number." },
  { key: "valuationBasis", label: "Valuation basis", unit: "select", options: ["market", "assessed", "purchase_price"], hint: "Market value, a taxing authority's assessed value, or the purchase price. An assessed value produces a systematically different cap rate, and the result says which basis it used." },
  { key: "structureClass", label: "Building class", unit: "select", options: ["residential", "commercial"], hint: "Residential or commercial. With expenses unmeasured, a commercial building gets no NOI at all — the residential rule of thumb does not apply under its leases." },
  { key: "opExBps", label: "— or your expense ratio (basis points of collections)", unit: "number", optional: true, min: 0, max: 10000, hint: "Your own ratio, used only when expenses are unmeasured: 3500 is 35% of collections. Leave empty if the building has expense records — the measured figure wins — and with neither, the result says what it rested on." },
  { key: "debtServiceMonthlyCents", label: "Debt service ($/month)", unit: "cents", optional: true, min: 0, hint: "The monthly principal-and-interest payment, for cash flow and coverage. Left empty, those two figures are not computed — NOI does not depend on the loan." },
  { key: "purchasePriceCents", label: "Purchase price ($) — if acquiring", unit: "cents", optional: true, min: 1, hint: "Only for a purchase under consideration: with it, the underwrite carries an acquisition total cost the outcome can later be graded against. Left empty for a held building — no total is invented from the valuation." },
  { key: "closingCostsCents", label: "Closing costs ($)", unit: "cents", optional: true, min: 0, hint: "Added to the purchase price in the acquisition total. Requires a purchase price — closing costs alone are not a total." },
];
