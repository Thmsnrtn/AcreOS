/**
 * The agreed price and closing date a stage move carries.
 *
 * Asked for when a deal is accepted or closed, and never required: whether a
 * price must be there to close is an open founder decision, so a blank one is
 * written as blank and the money figures say how many deals have none.
 *
 * Pure and browser-safe: the screens and the bulk route read the same rule.
 */
import { z } from "zod";
import { isCalendarDate, parseCalendarDate } from "../dates/calendar";

/** The same ceiling `PUT /api/deals/:id` holds an offer to. */
const MAX_DEAL_AMOUNT = 1_000_000_000;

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

/** One deal's details as a stage move sends them. Absent = left as it is. */
export const stageDetailsSchema = z.object({
  acceptedAmount: z
    .string()
    .regex(/^\d{1,10}(\.\d{1,2})?$/, "The agreed price must be a dollar amount")
    .refine((v) => Number(v) > 0 && Number(v) <= MAX_DEAL_AMOUNT, "The agreed price must be above $0 and at most $1,000,000,000")
    .nullable()
    .optional(),
  closingDate: z
    .string()
    .refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && isCalendarDate(v), "The closing date must be a real date")
    .transform((v) => parseCalendarDate(v))
    .nullable()
    .optional(),
});

/** The details in `POST /api/deals/bulk-stage-update`, one entry per deal. */
export const bulkStageDetailsSchema = z.object({
  details: z.array(stageDetailsSchema.extend({ id: z.number().int().positive() })).default([]),
});
