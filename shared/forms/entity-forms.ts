/**
 * What a person types into each create/edit form — one sentence per refusal.
 *
 * Every react-hook-form in client/src that resolves through zod resolves
 * against a schema exported HERE (`tests/unit/formsSpeakPlainly.test.ts`
 * parses the call sites and fails when one resolves anywhere else). The row
 * schemas (`insertXSchema`) describe a database row; a person fills in a form.
 * Validating a form against a row schema produced two staging defects on
 * 2026-12-04: raw schema text under a field ("Invalid input: expected number,
 * received undefined") and a form that could not be submitted because it
 * required a field it never rendered (the Create Note modal).
 *
 * Rules for this file:
 *   - every required field names itself and says what to enter — for a field
 *     left empty AND for a value of the wrong kind (`{ error }` sets both);
 *   - a form requires only fields it renders or defaults;
 *   - imports nothing but zod and the other hand-written client-safe form
 *     modules (never drizzle, never `@shared/schema`).
 */
import { z } from "zod";
import { insertCampaignSchema } from "./campaign";
import { insertDealSchema } from "./deal";
import { insertLeadSchema } from "./lead";
import { insertPropertySchema } from "./property";
import { insertTargetCountySchema } from "./target-county";

/** A required text field: the same sentence for "left empty" and "not text". */
const requiredText = (sentence: string) => z.string({ error: sentence }).min(1, sentence);
/** A required choice from a list. */
const requiredChoice = <T extends readonly [string, ...string[]]>(values: T, sentence: string) =>
  z.enum(values, { error: sentence });
/** A required record id chosen from a list (a property, a note, a template…). */
const requiredId = (sentence: string) => z.number({ error: sentence }).int(sentence).min(1, sentence);
/** The amount a typed numeric() field holds; null when blank or not a number. */
const amountOf = (v: unknown): number | null => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const text = String(v).trim();
  if (text === "") return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
};
/** An optional money field typed as text: blank is fine, anything else must be $0 or more. */
const optionalAmount = (sentence: string) =>
  z
    .string({ error: sentence })
    .nullable()
    .optional()
    .refine((v) => v == null || v.trim() === "" || (amountOf(v) !== null && (amountOf(v) as number) >= 0), sentence);
/** A number the user typed into a coerced numeric field (blank reads as 0, as `Number("")` does). */
const typedNumber = (sentence: string, min: number, max = Number.POSITIVE_INFINITY) =>
  z.coerce.number({ error: sentence }).min(min, sentence).max(max, sentence);

// ── Deals ───────────────────────────────────────────────────────────────────

const DEAL_MESSAGES = {
  type: "Choose whether this is an acquisition or a disposition.",
  propertyId: "Choose the property this is for.",
  offerAmount: "Enter the offer as an amount of $0 or more, or leave it blank.",
  offerDate: "Enter a valid offer date, or leave it blank.",
  closingDate: "Enter a valid target closing date, or leave it blank.",
  closingBeforeOffer: "The target closing can't be before the offer date. Choose a closing date on or after the offer date.",
} as const;

export const dealCreateFormSchema = insertDealSchema
  .extend({
    propertyId: requiredId(DEAL_MESSAGES.propertyId),
    type: requiredText(DEAL_MESSAGES.type),
    offerAmount: optionalAmount(DEAL_MESSAGES.offerAmount),
    offerDate: z.date({ error: DEAL_MESSAGES.offerDate }).nullable().optional(),
    closingDate: z.date({ error: DEAL_MESSAGES.closingDate }).nullable().optional(),
  })
  .superRefine((deal, ctx) => {
    const { offerDate, closingDate } = deal;
    if (
      offerDate instanceof Date && closingDate instanceof Date &&
      !Number.isNaN(offerDate.getTime()) && !Number.isNaN(closingDate.getTime()) &&
      closingDate.getTime() < offerDate.getTime()
    ) {
      ctx.addIssue({ code: "custom", path: ["closingDate"], message: DEAL_MESSAGES.closingBeforeOffer });
    }
  });

// ── Leads ───────────────────────────────────────────────────────────────────

/** "(555) 123-4567" for a 10-digit (or 1+10) US number; anything else is returned untouched. */
const formatUsPhone = (phone: string): string => {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  if (digits.length === 11 && digits.startsWith("1")) return `(${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  return phone;
};

export const leadFormSchema = insertLeadSchema.extend({
  firstName: z
    .string({ error: "Enter the lead's first name." })
    .min(1, "Enter the lead's first name.")
    .max(100, "First name is too long — keep it under 100 characters."),
  lastName: z
    .string({ error: "Enter the lead's last name." })
    .min(1, "Enter the lead's last name.")
    .max(100, "Last name is too long — keep it under 100 characters."),
  email: z
    .string()
    .optional()
    .refine(
      (val) => !val || /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(val),
      { message: "Please enter a valid email address (e.g., name@example.com)" },
    ),
  phone: z
    .string()
    .optional()
    .transform((val) => (val ? formatUsPhone(val) : val))
    .refine(
      (val) => {
        if (!val) return true;
        const digits = val.replace(/\D/g, "");
        return digits.length === 10 || (digits.length === 11 && digits.startsWith("1"));
      },
      { message: "Please enter a valid 10-digit US phone number" },
    ),
  status: requiredText("Choose a status for this lead."),
});

// ── Properties ──────────────────────────────────────────────────────────────

const apnPattern = /^[\d]+([-][\d]+)*$/;

export const propertyFormSchema = insertPropertySchema.extend({
  apn: z
    .string({ error: "Enter the parcel's APN (Assessor Parcel Number)." })
    .min(1, "Enter the parcel's APN (Assessor Parcel Number).")
    .refine((val) => apnPattern.test(val.replace(/\s/g, "")), {
      message: "Please enter a valid APN format (e.g., 123-456-789 or 12345678)",
    }),
  county: requiredText("Enter the county the parcel is in."),
  state: z
    .string({ error: "Enter the 2-letter state code (e.g., CA, TX)." })
    .min(1, "Enter the 2-letter state code (e.g., CA, TX).")
    .max(2, "Please use 2-letter state code (e.g., CA, TX)")
    .refine((val) => /^[A-Za-z]{2}$/.test(val), {
      message: "Please enter a valid 2-letter state code (e.g., CA, TX)",
    }),
  sizeAcres: z
    .string({ error: "Enter the parcel's size in acres (e.g., 5.0)." })
    .min(1, "Enter the parcel's size in acres (e.g., 5.0).")
    .refine((val) => !isNaN(Number(val)) && Number(val) > 0, {
      message: "Please enter a valid acreage (e.g., 5.0)",
    }),
  purchasePrice: z
    .string()
    .optional()
    .refine((val) => !val || (!isNaN(Number(val)) && Number(val) >= 0), {
      message: "Please enter a valid purchase price",
    }),
  marketValue: z
    .string()
    .optional()
    .refine((val) => !val || (!isNaN(Number(val)) && Number(val) >= 0), {
      message: "Please enter a valid market value",
    }),
  status: requiredText("Choose a status for this property."),
});

// ── Campaigns, counties ─────────────────────────────────────────────────────

export const campaignFormSchema = insertCampaignSchema.omit({ organizationId: true }).extend({
  name: requiredText("Enter a name for the campaign."),
  type: requiredText("Choose a campaign type — direct mail, email or text."),
});

export const countyFormSchema = insertTargetCountySchema.omit({ organizationId: true }).extend({
  name: requiredText("Enter the county's name."),
  state: requiredText("Enter the county's state."),
});

// ── Tasks ───────────────────────────────────────────────────────────────────

export const taskFormSchema = z.object({
  title: requiredText("Enter a title for the task."),
  description: z.string().optional(),
  dueDate: z.string().optional(),
  priority: requiredChoice(["low", "medium", "high", "urgent"], "Choose a priority — low, medium, high or urgent."),
  status: z.enum(["pending", "in_progress", "completed", "cancelled"], { error: "Choose a status for the task." }).default("pending"),
  assignedTo: z.number().optional().nullable(),
  entityType: z.enum(["lead", "property", "deal", "none"], { error: "Choose what the task is about, or none." }).default("none"),
  entityId: z.number().optional().nullable(),
  isRecurring: z.boolean().default(false),
  recurrenceRule: z.enum(["daily", "weekly", "monthly", "yearly"], { error: "Choose how often the task repeats." }).optional().nullable(),
});

// ── Listings ────────────────────────────────────────────────────────────────

export const listingFormSchema = z.object({
  propertyId: requiredId("Please select a property"),
  title: requiredText("Enter a title for the listing."),
  description: z.string().optional(),
  askingPrice: requiredText("Enter the asking price."),
  minimumPrice: z.string().optional(),
  sellerFinancingAvailable: z.boolean().default(false),
  downPaymentMin: z.string().optional(),
  monthlyPaymentMin: z.string().optional(),
  interestRate: z.string().optional(),
  termMonths: z.number().optional(),
  photoUrls: z.string().optional(),
  syndicationTargets: z.array(z.string()).default([]),
});

// ── Documents ───────────────────────────────────────────────────────────────

export const documentTemplateFormSchema = z.object({
  name: requiredText("Enter a name for the template."),
  type: requiredText("Choose the template's type."),
  category: z.string().default("closing"),
  content: requiredText("Write the template's content."),
});

export const generateDocFormSchema = z.object({
  templateId: requiredId("Please select a template"),
  dealId: z.number().optional(),
  propertyId: z.number().optional(),
  name: z.string().optional(),
});

export const templateEditorFormSchema = z.object({
  name: requiredText("Enter a name for the template."),
  type: requiredText("Choose the template's type."),
  category: requiredText("Choose the template's category."),
  content: requiredText("Write the template's content."),
  isActive: z.boolean().default(true),
});

export const promissoryNoteDocFormSchema = z.object({
  noteId: requiredId("Choose the note this document is for."),
});

export const warrantyDeedDocFormSchema = z.object({
  propertyId: requiredId("Choose the property this document is for."),
});

export const settlementStatementDocFormSchema = z.object({
  propertyId: requiredId("Choose the property this document is for."),
  purchasePrice: z.number().min(0, "Enter the purchase price as $0 or more.").optional(),
  closingDate: z.string().optional(),
  buyerName: z.string().optional(),
  sellerName: z.string().optional(),
  earnestMoney: z.number().min(0, "Enter the earnest money as $0 or more.").optional(),
  titleInsurance: z.number().min(0, "Enter the title insurance as $0 or more.").optional(),
  recordingFees: z.number().min(0, "Enter the recording fees as $0 or more.").optional(),
  escrowFees: z.number().min(0, "Enter the escrow fees as $0 or more.").optional(),
  transferTax: z.number().min(0, "Enter the transfer tax as $0 or more.").optional(),
});

export const offerLetterDocFormSchema = z.object({
  propertyId: requiredId("Choose the property this offer is for."),
  leadId: requiredId("Choose the lead this offer is addressed to."),
  offerAmount: z.number().min(0, "Enter the offer as $0 or more.").optional(),
  earnestMoney: z.number().min(0, "Enter the earnest money as $0 or more.").optional(),
  closingDate: z.string().optional(),
  additionalTerms: z.string().optional(),
});

export const propertyFlyerDocFormSchema = z.object({
  propertyId: requiredId("Choose the property this flyer is for."),
  headline: z.string().optional(),
  price: z.number().min(0, "Enter the price as $0 or more.").optional(),
  priceLabel: z.string().optional(),
  contactName: z.string().optional(),
  contactPhone: z.string().optional(),
  contactEmail: z.string().optional(),
});

// ── Mail identity, deal calculator ──────────────────────────────────────────

export const mailIdentityFormSchema = z.object({
  name: requiredText("Enter a name for this identity."),
  companyName: requiredText("Enter your company name."),
  addressLine1: requiredText("Enter the street address."),
  addressLine2: z.string().optional(),
  city: requiredText("Enter the city."),
  state: z
    .string({ error: "Choose the state." })
    .min(2, "Choose the state.")
    .max(2, "Use 2-letter state code"),
  zipCode: z.string({ error: "Enter the ZIP code." }).min(5, "Enter the 5-digit ZIP code."),
  country: z.string().default("US"),
});

export const dealCalculatorFormSchema = z.object({
  purchasePrice: typedNumber("Enter the purchase price as $0 or more.", 0),
  downPayment: typedNumber("Enter the down payment as $0 or more.", 0),
  interestRate: typedNumber("Enter the yearly interest rate, from 0 to 100.", 0, 100),
  holdingCostsMonthly: typedNumber("Enter the monthly holding costs as $0 or more.", 0),
  holdingPeriodMonths: typedNumber("Enter the holding period in months — at least 1.", 1),
  improvementCosts: typedNumber("Enter the improvement costs as $0 or more.", 0),
  expectedSalePrice: typedNumber("Enter the expected sale price as $0 or more.", 0),
});

// ── Record payment ──────────────────────────────────────────────────────────

/**
 * The Record-payment dialog's one typed field. `null` is "fine"; otherwise the
 * sentence to show. The server refuses a non-positive amount ("amount must be
 * greater than zero") and an amount over the payoff; the first is caught here
 * so no request is made for it, the second only the server can know.
 */
export function paymentAmountProblem(raw: unknown): string | null {
  const text = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
  if (text === "") return "Enter the amount the borrower paid.";
  const n = Number(text);
  if (!Number.isFinite(n)) return "Enter the amount as a number, like 250 or 250.50.";
  if (n <= 0) return "Enter an amount greater than $0.";
  return null;
}

/** Note statuses the server takes a payment against (mirrored by `servicedNoteTakesPayment`). */
export const NOTE_STATUSES_TAKING_PAYMENT: ReadonlySet<string> = new Set(["active", "defaulted", "late", "delinquent"]);
