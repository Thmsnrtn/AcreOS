/**
 * The short-term-rental acquisition/hold form (engine `str_acquisition`).
 * Conventions: shared/economics/engineFields.ts.
 *
 * Every revenue and cost line is a figure the OPERATOR entered — their own
 * ADR, their own occupancy assumption, their own fees. There is no market
 * ADR, no comp and no "typical" occupancy anywhere in this form: the engine
 * refuses an absent one rather than defaulting it, because a silent default
 * is exactly how a short-term rental looks profitable on numbers the
 * operator never believed. That is why everything except the financing
 * block is required here.
 */
import type { EngineField } from "../engineFields";

export const STR_ACQUISITION_FIELDS: readonly EngineField[] = [
  { key: "purchasePriceCents", label: "Purchase price ($)", unit: "cents", min: 1 },
  { key: "closingCostsCents", label: "Closing costs ($)", unit: "cents", min: 0, hint: "Required as your own figure — enter 0 only if there genuinely are none." },
  { key: "adrCents", label: "Your nightly rate — ADR ($)", unit: "cents", min: 1, hint: "The average daily rate YOU expect to achieve. It is your assumption, not a market rate — Eighty Chains has no market-ADR source and invents none." },
  { key: "occupancyPct", label: "Occupancy (%)", unit: "percent", min: 0, max: 100, hint: "Share of the year's 365 nights you expect booked — your assumption, not a measured trailing occupancy." },
  { key: "guestFeesPerStayCents", label: "Guest fees per stay ($)", unit: "cents", min: 0, hint: "Fees you charge the guest per stay (cleaning fee charged, pet fee, etc.) — enter 0 if you charge none." },
  { key: "cleaningCostPerStayCents", label: "Cleaning cost per stay ($)", unit: "cents", min: 0, hint: "What YOU pay to clean per turnover — enter 0 only if cleaning genuinely costs you nothing." },
  { key: "platformFeePct", label: "Platform / channel fee (% of room revenue)", unit: "percent", min: 0, max: 100, hint: "The cut your channel takes from gross room revenue — enter 0 for direct bookings only." },
  { key: "averageStayNights", label: "Average stay (nights)", unit: "number", min: 1, hint: "Derives the year's stays — and therefore turnovers, guest fees and cleaning costs." },
  { key: "annualFixedExpensesCents", label: "Fixed costs per year ($)", unit: "cents", min: 0, hint: "Taxes, insurance, utilities, supplies, licences — one annual figure, entered by you." },
  { key: "downPaymentPct", label: "Down payment (%)", unit: "percent", optional: true, min: 0, max: 100, hint: "Leave empty to model an all-cash purchase." },
  { key: "interestRatePct", label: "Interest rate (%)", unit: "percent", optional: true, min: 0, max: 30 },
  { key: "amortizationYears", label: "Amortization (years)", unit: "count", optional: true, min: 1, max: 40 },
];
