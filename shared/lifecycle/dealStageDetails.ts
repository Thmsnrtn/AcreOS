/**
 * The agreed price and closing date a stage move carries.
 *
 * Asked for when a deal is accepted or closed, and never required: whether a
 * price must be there to close is an open founder decision, so a blank one is
 * written as blank and the money figures say how many deals have none.
 *
 * Pure. The typed-amount rule the screens share is in `dealAmount.ts`, without zod.
 */
import { z } from "zod";
import { isCalendarDate, parseCalendarDate } from "../dates/calendar";
import { MAX_DEAL_AMOUNT } from "./dealAmount";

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
