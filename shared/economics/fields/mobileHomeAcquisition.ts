/**
 * The mobile-home park acquisition form (engine `mobile_home_acquisition`).
 * Conventions: shared/economics/engineFields.ts.
 *
 * Every line is a RECORDED figure — the price the operator entered, the
 * recorded pads and which of them are occupied, the recorded lot rent, the
 * recorded park-owned-home count and the home rent recorded for those
 * homes, the recovery on recorded utility billback statements, and the
 * operating expenses measured from the expense records. There is no
 * market lot rent, no market occupancy and no comp anywhere in this form:
 * with no measured expenses and no ratio of the operator's own, the
 * engine returns no NOI rather than an invented one.
 *
 * The POH/TOH mix and any home designation are the OPERATOR'S OWN RECORD.
 * Nothing here is checked against a title, DMV or chattel registry, and
 * nothing in the form or the result presents it as if it were.
 */
import type { EngineField } from "../engineFields";

export const MOBILE_HOME_ACQUISITION_FIELDS: readonly EngineField[] = [
  { key: "purchasePriceCents", label: "Price you are underwriting ($)", unit: "cents", min: 1, hint: "The price you entered for this acquisition — the cap rate's denominator. It is not a market value or an assessed value, and nothing substitutes one." },
  { key: "closingCostsCents", label: "Closing costs ($)", unit: "cents", optional: true, min: 0, hint: "Left empty, closing costs are excluded — and the result says so." },
  { key: "lotCount", label: "Recorded pads", unit: "count", min: 1, hint: "How many pads are recorded on the property. With none recorded there is no park to underwrite." },
  { key: "occupiedLotCount", label: "Recorded occupied pads", unit: "count", min: 0, hint: "How many of the recorded pads carry a recorded occupancy. Income is taken at recorded occupancy only — vacant pads contribute nothing and no lease-up is projected." },
  { key: "parkOwnedHomeCount", label: "Occupied pads with a park-owned home (your record)", unit: "count", min: 0, hint: "Your own record of how many occupied pads carry a park-owned home; the rest are tenant-owned. This is your designation, recorded as you state it — it is not checked against any title or registry." },
  { key: "monthlyLotRentCents", label: "Recorded lot rent, all occupied pads ($/month)", unit: "cents", min: 0, hint: "The total recorded monthly lot rent across the occupied pads — the ground rent every occupied pad pays, park-owned and tenant-owned homes alike." },
  { key: "monthlyPohHomeRentCents", label: "Recorded home rent on park-owned homes ($/month)", unit: "cents", optional: true, min: 0, hint: "The home rent recorded on top of lot rent for the park-owned homes. Required when the count above is above zero: a lump sum with no recorded split is refused, never decomposed by a guess." },
  { key: "utilityRecoveryMonthlyCents", label: "Utility pass-through recovery ($/month)", unit: "cents", optional: true, min: 0, hint: "Monthly recovery from recorded utility billback statements only. Left empty, recoveries are excluded and the result says so — none is assumed." },
  { key: "measuredOpExMonthlyCents", label: "Measured operating expenses ($/month)", unit: "cents", optional: true, min: 0, hint: "Operating expenses measured from the property's expense records. Required when the row count below is above zero." },
  { key: "measuredOpExRowCount", label: "Expense records measured", unit: "count", min: 0, hint: "How many expense records the measured figure comes from. Zero means expenses are unmeasured — enter 0 only if nothing was measured." },
  { key: "measuredOpExMonthsCovered", label: "Months the measured expenses cover", unit: "count", min: 0, hint: "The span the measured expense records cover, in whole months." },
  { key: "opExBps", label: "— or your expense ratio (basis points of income)", unit: "number", optional: true, min: 0, max: 10000, hint: "Your own ratio, used only when expenses are unmeasured: 3500 is 35% of income. Leave empty if you entered measured expenses — and with neither, the engine returns no NOI." },
  { key: "downPaymentPct", label: "Down payment (%)", unit: "percent", optional: true, min: 0, max: 100, hint: "Leave empty to model an all-cash purchase. Below 100%, the loan's rate and term below are required — a loan with no recorded terms is refused." },
  { key: "interestRatePct", label: "Interest rate (%)", unit: "percent", optional: true, min: 0, max: 30 },
  { key: "amortizationYears", label: "Amortization (years)", unit: "count", optional: true, min: 1, max: 40 },
];
