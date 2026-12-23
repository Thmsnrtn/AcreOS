/**
 * A dollar amount as a person types it for a deal.
 *
 * On its own, away from the zod schemas in `dealStageDetails.ts`: the search
 * palette asks for the agreed price, the palette is in the founder build too,
 * and importing it from there put the whole of zod (72 KB) in that build.
 */

/** The same ceiling `PUT /api/deals/:id` holds an offer to. */
export const MAX_DEAL_AMOUNT = 1_000_000_000;

export type TypedAmount = { ok: true; value: string | null } | { ok: false; message: string };

/** "$12,500.50" → "12500.50"; blank → null; anything that is not money is refused. */
export function readDealAmount(typed: string, { allowZero = false }: { allowZero?: boolean } = {}): TypedAmount {
  const text = typed.replace(/[$,\s]/g, "");
  if (text === "") return { ok: true, value: null };
  if (!/^\d*\.?\d{1,2}$|^\d+\.$/.test(text)) {
    return { ok: false, message: "Enter a dollar amount, like 12500 or 12,500.50." };
  }
  const amount = Number(text);
  if (amount === 0 && !allowZero) return { ok: false, message: "Enter an amount above $0, or leave it blank." };
  if (amount > MAX_DEAL_AMOUNT) return { ok: false, message: "That is more than the $1,000,000,000 limit." };
  return { ok: true, value: amount.toFixed(2) };
}
