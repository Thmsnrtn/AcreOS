/**
 * The agent-investor own-book form (engine `agent_own_book_valuation`).
 * Conventions: shared/economics/engineFields.ts.
 *
 * The engine values ONLY from what it is handed: comparable sale prices the
 * operator selected and/or an AVM value the operator provides. Nothing here
 * fetches a comp or a valuation. With neither, the engine refuses rather than
 * guess, and the desk shows that refusal.
 *
 * Comparable sales are typed as up to five prices. The engine also needs
 * `compCount`, which is DERIVED from what was typed (`withCompCount`), never
 * typed separately, so a price the operator entered cannot be silently left
 * out of the count. A gap (comp 3 filled, comp 2 empty) is passed through
 * as typed and the engine refuses it by name.
 */
import type { EngineField } from "../engineFields";

/** How many comp-price fields the desk offers (the engine accepts up to ten). */
const AGENT_OWN_BOOK_COMP_FIELDS = 5;

const compFields: EngineField[] = Array.from({ length: AGENT_OWN_BOOK_COMP_FIELDS }, (_, i) => ({
  key: `comp${i + 1}SalePriceCents`,
  label: `Comparable sale ${i + 1} ($)`,
  unit: "cents" as const,
  optional: true,
  min: 1,
  ...(i === 0
    ? { hint: "Sale prices of comps YOU selected, in order. The value uses their median. Leave empty if you are using an AVM value only." }
    : {}),
}));

export const AGENT_OWN_BOOK_VALUATION_FIELDS: readonly EngineField[] = [
  { key: "askingPriceCents", label: "Asking price ($)", unit: "cents", min: 1, hint: "The price your call is weighed against. Profit is the estimated value less this, rehab and closing." },
  { key: "targetMarginPct", label: "Your target margin (% of value)", unit: "percent", min: 0, max: 99.99, hint: "Your own rule. It sets the most you can offer; nothing defaults it." },
  ...compFields,
  { key: "avmValueCents", label: "AVM value you have ($)", unit: "cents", optional: true, min: 1, hint: "A value from a source you hold. It is recorded as provided; Eighty Chains does not fetch one here." },
  { key: "rehabEstimateCents", label: "Rehab budget ($)", unit: "cents", optional: true, min: 0, hint: "Left empty, no rehab is deducted — and the result says so." },
  { key: "closingCostCents", label: "Closing costs ($)", unit: "cents", optional: true, min: 0, hint: "Left empty, no closing costs are deducted — and the result says so." },
];

/**
 * The engine's `compCount`, derived from the typed comp prices: the highest
 * comp index that holds a price. Absent when no comp was typed.
 */
export function withCompCount(inputs: Record<string, number | string>): Record<string, number | string> {
  let highest = 0;
  for (let i = 1; i <= AGENT_OWN_BOOK_COMP_FIELDS; i++) {
    if (inputs[`comp${i}SalePriceCents`] !== undefined) highest = i;
  }
  const { compCount: _ignored, ...rest } = inputs;
  return highest > 0 ? { ...rest, compCount: highest } : rest;
}
