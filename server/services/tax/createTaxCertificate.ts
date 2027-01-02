/**
 * Creating a tax certificate — the ONE rule every hand-entered create path
 * shares: the single create (POST /api/tax-certificates) and the bulk CSV
 * import (POST /api/tax-certificates/import[/preview]).
 *
 * Split in two so an import can judge every row before it writes any:
 *
 *   prepareTaxCertificate()      PURE. Validates the input and makes the
 *                                three-way redemption-deadline decision
 *                                (founder decision 2026-10-28), returning
 *                                either a ready-to-insert value or a
 *                                plain-words refusal. Reads nothing, writes
 *                                nothing.
 *   prepareImportedTaxCertificateRow()  the same decision for one import
 *                                row, over the import's narrower field set:
 *                                no owner mailing address and no listing or
 *                                property link (those are added on the
 *                                certificate afterwards). Unknown columns are
 *                                refused by name.
 *   writePreparedTaxCertificate() the write: the insert and the expiry on the
 *                                tax calendar, on whichever executor it is
 *                                given (the pool, or an import's transaction).
 *
 * The cert.acquired emit is the caller's, and only after its write is durable
 * (`announceCertAcquired`), so an import that rolls back announces nothing.
 *
 * The won-bid handoff (routes-tax-researcher.ts) builds its certificate from
 * the auction lot with its own builder and is NOT on this path.
 */

import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import { taxCertificates, TAX_CERT_SALE_TYPES, type TaxRuleCited } from "@shared/schema";
import { isCalendarDate } from "@shared/dates/calendar";
import { missingOwnerAddressParts } from "@shared/tax/notice";
import { computeRedemptionDeadline, STATE_REDEMPTION_RULES } from "../redemptionClock";
import { emitCertAcquired, type CertEventRow } from "../certificateEvents";
import { CANCELLED_IS_CORRECTED } from "./correctCertificate";
import { deadlineRuleFor, registerRedemptionExpiry } from "./taxEvents";

type Executor = Pick<typeof db, "insert" | "select">;
export type TaxCertificateRow = typeof taxCertificates.$inferSelect;
type TaxCertificateInsert = typeof taxCertificates.$inferInsert;
type DeadlineSource = "computed_preliminary" | "operator_entered";

/**
 * The owner's mailing address typed on a certificate: every part a mailed
 * notice needs (missingOwnerAddressParts, the notice's own rule), or no
 * address at all.
 */
export const completeOwnerAddressSchema = z
  .object({
    line1: z.string().max(200).optional(),
    city: z.string().max(120).optional(),
    state: z.string().max(60).optional(),
    zip: z.string().max(20).optional(),
  })
  .passthrough()
  .superRefine((a, ctx) => {
    const missing = missingOwnerAddressParts(a);
    if (missing.length > 0) ctx.addIssue({ code: "custom", message: `the owner's mailing address needs its ${missing.join(", ")}` });
  });

/**
 * The fields a certificate import carries. The single create accepts these
 * plus the record-linking and owner-contact fields below; an import does not.
 * Import rows go through `.strict()`, so a column outside this set is
 * refused by name rather than silently dropped or silently written.
 */
const certificateImportFields = {
  state: z.string().length(2),
  county: z.string().min(1).max(120),
  apn: z.string().min(1).max(120),
  certificateNumber: z.string().max(120).optional(),
  saleType: z.enum(TAX_CERT_SALE_TYPES),
  saleDate: z.string().min(1),
  purchaseAmountCents: z.number().int().nonnegative(),
  bidDownRateBps: z.number().int().min(0).max(10_000).optional(),
  ownerName: z.string().max(240).optional(),
  ownerOccupiedAtSale: z.boolean().optional(),
  // The county's own redemption deadline, for a state RangeMeridian has no encoded
  // rule for (or whose deadline runs from an event RangeMeridian cannot date). Never
  // used to override a computed deadline; always paired with where it came from.
  redemptionDeadline: z.string().refine(isCalendarDate, "not a calendar date (YYYY-MM-DD)").optional(),
  redemptionDeadlineSource: z.string().trim().min(3).max(500).optional(),
};

const deadlineNeedsSource = (d: { redemptionDeadline?: string; redemptionDeadlineSource?: string }) =>
  (d.redemptionDeadline === undefined) === (d.redemptionDeadlineSource === undefined);
const DEADLINE_NEEDS_SOURCE = {
  message: "a redemption deadline you enter needs its source (e.g. the county's certificate or notice), and a source needs the deadline",
  path: ["redemptionDeadlineSource"],
};

/** The single create's body. Parsed at the route boundary, then again in prepareTaxCertificate. */
export const createTaxCertificateSchema = z.object({
  ...certificateImportFields,
  ownerAddress: completeOwnerAddressSchema.optional(),
  scraTollingApplied: z.boolean().optional(),
  listingId: z.number().int().positive().optional(),
  propertyId: z.number().int().positive().optional(),
  notes: z.string().max(8_000).optional(),
}).refine(deadlineNeedsSource, DEADLINE_NEEDS_SOURCE);

const importTaxCertificateRowSchema = z
  .object(certificateImportFields)
  .strict()
  .refine(deadlineNeedsSource, DEADLINE_NEEDS_SOURCE);

/** What the deadline decision reads: a create's fields minus owner contact. */
type CertificateDecisionInput = Omit<z.infer<typeof createTaxCertificateSchema>, "ownerAddress">;

/** A certificate that passed every check, ready to insert. */
export interface PreparedTaxCertificate {
  organizationId: number;
  values: TaxCertificateInsert & { state: string; county: string; apn: string; saleDate: string; redemptionDeadline: string };
  /** The encoded rule says there is no redemption: the certificate is the deed, and nothing goes on the tax calendar. */
  noRedemption: boolean;
  redemptionDeadline: string;
  deadlineSource: DeadlineSource;
  /** Where an operator-entered deadline came from (only when deadlineSource is operator_entered). */
  operatorDeadlineSource?: string;
}

export type PrepareOutcome =
  | { kind: "ready"; certificate: PreparedTaxCertificate }
  | { kind: "invalid"; error: z.ZodError }
  | { kind: "refused"; message: string; details?: { needs: string[] } };

/**
 * Validate one certificate and decide its redemption deadline. PURE.
 *
 * Three different situations, never conflated (founder decision 2026-10-28).
 * Until then a null deadline — for ANY reason — recorded the certificate as
 * 'deed_obtained' with the sale date as its deadline: a lien in any of the 41
 * states with no encoded rule was shown as an owned deed whose redemption
 * period had already run.
 *   1. The encoded rule says there is no redemption (NC): the certificate is
 *      the deed; the sale date stands in the NOT NULL column and the status
 *      says why.
 *   2. A deadline was computed from the encoded rule.
 *   3. No deadline can be computed (no rule, or one that runs from an event
 *      RangeMeridian cannot date): only the county's own deadline, entered with its
 *      source, is recorded — otherwise refuse.
 */
export function prepareTaxCertificate(organizationId: number, input: unknown): PrepareOutcome {
  const parsed = createTaxCertificateSchema.safeParse(input);
  if (!parsed.success) return { kind: "invalid", error: parsed.error };
  const { ownerAddress, ...rest } = parsed.data;
  const outcome = decideTaxCertificate(organizationId, rest);
  if (outcome.kind === "ready") outcome.certificate.values.ownerAddress = ownerAddress ?? null;
  return outcome;
}

/**
 * One import row: the same decision as a single create, over the import's
 * own field set (no owner contact, no record links). Unknown columns are
 * refused by name (`.strict()`).
 */
function prepareImportedTaxCertificateRow(organizationId: number, input: unknown): PrepareOutcome {
  const parsed = importTaxCertificateRowSchema.safeParse(input);
  if (!parsed.success) return { kind: "invalid", error: parsed.error };
  return decideTaxCertificate(organizationId, parsed.data);
}

function decideTaxCertificate(organizationId: number, data: CertificateDecisionInput): PrepareOutcome {

  // Per-state anchor logic + owner-occupied modifier handled in the service.
  const deadline = computeRedemptionDeadline({
    state: data.state,
    saleDate: data.saleDate,
    ownerOccupied: data.ownerOccupiedAtSale,
    scraTolling: data.scraTollingApplied,
  });

  const rule = STATE_REDEMPTION_RULES[data.state.toUpperCase()];
  const noRedemption = rule?.interestModel === "no_redemption";
  let recordedDeadline: string;
  let deadlineSource: DeadlineSource = "computed_preliminary";
  let notes = data.notes ?? null;
  if (noRedemption) {
    recordedDeadline = data.saleDate;
  } else if (deadline !== null) {
    recordedDeadline = deadline;
  } else if (data.redemptionDeadline && data.redemptionDeadlineSource) {
    deadlineSource = "operator_entered";
    if (data.redemptionDeadline < data.saleDate) {
      return { kind: "refused", message: "The redemption deadline you entered is before the sale date." };
    }
    recordedDeadline = data.redemptionDeadline;
    const line = `Redemption deadline entered by the operator (RangeMeridian has no rule to compute it). Source: ${data.redemptionDeadlineSource}`;
    notes = notes ? `${notes}\n${line}` : line;
  } else {
    return {
      kind: "refused",
      message: rule
        ? `The ${data.state.toUpperCase()} redemption deadline runs from an event RangeMeridian cannot date (${rule.deadlineAnchor.replace(/_/g, " ")}). Enter the deadline from the county's records, with its source.`
        : `RangeMeridian has no encoded redemption rule for ${data.state.toUpperCase()}, so it cannot compute the deadline and will not guess one. Enter the deadline from the county's records, with its source.`,
      details: { needs: ["redemptionDeadline", "redemptionDeadlineSource"] },
    };
  }

  return {
    kind: "ready",
    certificate: {
      organizationId,
      noRedemption,
      redemptionDeadline: recordedDeadline,
      deadlineSource,
      operatorDeadlineSource: deadlineSource === "operator_entered" ? data.redemptionDeadlineSource : undefined,
      values: {
        organizationId,
        state: data.state.toUpperCase(),
        county: data.county,
        apn: data.apn,
        certificateNumber: data.certificateNumber ?? null,
        saleType: data.saleType,
        saleDate: data.saleDate,
        purchaseAmountCents: data.purchaseAmountCents,
        bidDownRateBps: data.bidDownRateBps ?? null,
        ownerName: data.ownerName ?? null,
        ownerOccupiedAtSale: data.ownerOccupiedAtSale ?? null,
        scraTollingApplied: data.scraTollingApplied ?? null,
        listingId: data.listingId ?? null,
        propertyId: data.propertyId ?? null,
        redemptionDeadline: recordedDeadline,
        deadlineSource,
        status: noRedemption ? "deed_obtained" : "active",
        notes,
      },
    },
  };
}

/**
 * What a prepared certificate's deadline rests on, for the tax calendar. Reads
 * the org's county procedure (org-scoped, in deadlineRuleFor).
 */
function citeDeadline(p: PreparedTaxCertificate, saved?: { state: string; county: string; saleDate: string }): Promise<TaxRuleCited> {
  const c = saved ?? p.values;
  return deadlineRuleFor(
    p.organizationId,
    { state: c.state, county: c.county, saleDate: c.saleDate, deadline: p.redemptionDeadline },
    p.deadlineSource,
    p.operatorDeadlineSource,
  );
}

/**
 * The write: insert the certificate and register its expiry on the tax
 * calendar, citing what the deadline rests on. On `executor` — the pool for a
 * single create, the transaction for an import. Returns null when the insert
 * returned no row. Emits nothing (see announceCertAcquired).
 */
export async function writePreparedTaxCertificate(
  executor: Executor,
  p: PreparedTaxCertificate,
  recordedBy: string,
  ruleCited?: TaxRuleCited,
): Promise<TaxCertificateRow | null> {
  const [row] = await executor.insert(taxCertificates).values(p.values).returning();
  if (!row) return null;
  if (!p.noRedemption) {
    await registerRedemptionExpiry(executor, {
      organizationId: p.organizationId,
      certificateId: row.id,
      date: p.redemptionDeadline,
      ruleCited: ruleCited ?? (await citeDeadline(p, { state: row.state, county: row.county, saleDate: row.saleDate as unknown as string })),
      recordedBy,
    });
  }
  return row;
}

// Build the CertEventRow slice the workflow emitters need from a full
// tax_certificates row. Real columns only — the `date` columns come back as
// ISO strings.
export function certEventRowFrom(row: TaxCertificateRow): CertEventRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    propertyId: row.propertyId ?? null,
    state: row.state,
    county: row.county,
    apn: row.apn,
    saleType: row.saleType,
    saleDate: row.saleDate as unknown as string,
    bidDownRateBps: row.bidDownRateBps ?? null,
    redemptionDeadline: row.redemptionDeadline as unknown as string,
    status: row.status,
    redeemedAt: (row.redeemedAt as unknown as string | null) ?? null,
    redeemedAmountCents: row.redeemedAmountCents ?? null,
  };
}

/**
 * A certificate create IS the genuine cert.acquired event — fire the
 * acquired-kickoff workflow lane. Fire-and-forget; never throws. Call it only
 * once the row is committed.
 */
export function announceCertAcquired(row: TaxCertificateRow): void {
  emitCertAcquired(certEventRowFrom(row));
}

// ── Bulk import ─────────────────────────────────────────────────────────────

/** The most rows one import may carry. */
export const TAX_CERT_IMPORT_MAX_ROWS = 2_000;

export interface TaxCertificateImportRowResult {
  /** 0-based position in the rows the client sent. */
  index: number;
  ok: boolean;
  errors?: string[];
  redemptionDeadline?: string;
  deadlineSource?: DeadlineSource;
  status?: "active" | "deed_obtained";
}

export interface TaxCertificateImportValidation {
  rows: TaxCertificateImportRowResult[];
  counts: { total: number; ok: number; failed: number };
}

const FIELD_LABELS: Record<string, string> = {
  state: "State",
  county: "County",
  apn: "APN",
  certificateNumber: "Certificate number",
  saleType: "Sale type",
  saleDate: "Sale date",
  purchaseAmountCents: "Purchase amount",
  bidDownRateBps: "Interest / bid-down rate",
  ownerName: "Owner name",
  ownerOccupiedAtSale: "Owner-occupied at sale",
  redemptionDeadline: "Redemption deadline",
  redemptionDeadlineSource: "Redemption deadline source",
};

/** One zod issue, in words an operator can act on. */
function issueInWords(issue: z.ZodError["issues"][number]): string {
  if (issue.code === "unrecognized_keys") {
    const cols = issue.keys.map((k) => `"${k}"`).join(", ");
    return `${cols} ${issue.keys.length === 1 ? "is not a column" : "are not columns"} a certificate import carries — add ${issue.keys.length === 1 ? "it" : "them"} on the certificate after it is imported.`;
  }
  const key = typeof issue.path[0] === "string" ? issue.path[0] : "";
  const label = FIELD_LABELS[key] ?? (key || "Row");
  if (issue.code === "invalid_type" && /received undefined/.test(issue.message)) return `${label} is missing.`;
  if (issue.code === "invalid_value" && key === "saleType") return `Sale type must be lien, deed or redeemable deed.`;
  return `${label}: ${issue.message}.`;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const naturalKey = (v: { state: string; county: string; apn: string; saleDate: string }) =>
  JSON.stringify([v.state, v.county, v.apn, v.saleDate]);

/**
 * Judge every row of an import. WRITES NOTHING. Each row goes through
 * prepareTaxCertificate — the same rule as a single create — and then the
 * natural key (state, county, APN, sale date) is checked against the earlier
 * rows of the file and against the organization's own certificates.
 */
export async function validateTaxCertificateImport(
  organizationId: number,
  rows: unknown[],
): Promise<{ validation: TaxCertificateImportValidation; prepared: Array<PreparedTaxCertificate | null> }> {
  const results: TaxCertificateImportRowResult[] = [];
  const prepared: Array<PreparedTaxCertificate | null> = [];

  rows.forEach((raw, index) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      results.push({ index, ok: false, errors: ["This row is not a certificate record."] });
      prepared.push(null);
      return;
    }
    // An import's sale date must be an unambiguous calendar day: it is the
    // anchor of a legal deadline and half of the duplicate key, so "6/1/24"
    // is never interpreted here (the importer converts dates it can read).
    const saleDate = (raw as Record<string, unknown>).saleDate;
    if (typeof saleDate === "string" && saleDate.length > 0 && !(ISO_DAY.test(saleDate) && isCalendarDate(saleDate))) {
      results.push({ index, ok: false, errors: [`Sale date "${saleDate}" is not a calendar date written YYYY-MM-DD.`] });
      prepared.push(null);
      return;
    }
    const outcome = prepareImportedTaxCertificateRow(organizationId, raw);
    if (outcome.kind === "invalid") {
      results.push({ index, ok: false, errors: outcome.error.issues.map(issueInWords) });
      prepared.push(null);
    } else if (outcome.kind === "refused") {
      results.push({ index, ok: false, errors: [outcome.message] });
      prepared.push(null);
    } else {
      const c = outcome.certificate;
      results.push({
        index,
        ok: true,
        redemptionDeadline: c.redemptionDeadline,
        deadlineSource: c.deadlineSource,
        status: c.noRedemption ? "deed_obtained" : "active",
      });
      prepared.push(c);
    }
  });

  // Duplicates within the file: a later row with the same natural key.
  const firstSeen = new Map<string, number>();
  prepared.forEach((p, i) => {
    if (!p) return;
    const k = naturalKey(p.values);
    const first = firstSeen.get(k);
    if (first === undefined) {
      firstSeen.set(k, i);
      return;
    }
    results[i] = { index: i, ok: false, errors: [`Same state, county, APN and sale date as row ${first + 1} of this file.`] };
    prepared[i] = null;
  });

  // Duplicates against the organization's own certificates (org-scoped; the
  // natural-key unique index is per organization).
  const apns = Array.from(new Set(prepared.flatMap((p) => (p ? [p.values.apn] : []))));
  const existing = new Map<string, string>();
  for (let i = 0; i < apns.length; i += 500) {
    const chunk = apns.slice(i, i + 500);
    const found = await db
      .select({ state: taxCertificates.state, county: taxCertificates.county, apn: taxCertificates.apn, saleDate: taxCertificates.saleDate, status: taxCertificates.status })
      .from(taxCertificates)
      .where(and(eq(taxCertificates.organizationId, organizationId), inArray(taxCertificates.apn, chunk)));
    for (const f of found) existing.set(naturalKey({ ...f, saleDate: f.saleDate as unknown as string }), f.status);
  }
  prepared.forEach((p, i) => {
    if (p && existing.has(naturalKey(p.values))) {
      const cancelled = existing.get(naturalKey(p.values)) === "cancelled" ? ` ${CANCELLED_IS_CORRECTED}` : "";
      results[i] = { index: i, ok: false, errors: [`A certificate for this state, county, APN and sale date is already on your redemption clock.${cancelled}`] };
      prepared[i] = null;
    }
  });

  const ok = results.filter((r) => r.ok).length;
  return { validation: { rows: results, counts: { total: results.length, ok, failed: results.length - ok } }, prepared };
}

export type TaxCertificateImportOutcome =
  | { status: "refused"; reason: string; validation: TaxCertificateImportValidation }
  | { status: "created"; created: number };

/**
 * Import certificates: re-validate everything (a preview is never trusted),
 * refuse unless EVERY row is good — nothing is imported partially — then
 * insert all rows and their calendar expiries in ONE transaction, and only
 * after it commits announce each cert.acquired.
 */
export async function importTaxCertificates(
  organizationId: number,
  rows: unknown[],
  recordedBy: string,
): Promise<TaxCertificateImportOutcome> {
  const { validation, prepared } = await validateTaxCertificateImport(organizationId, rows);
  const ready = prepared.filter((p): p is PreparedTaxCertificate => p !== null);
  if (validation.counts.failed > 0 || ready.length !== rows.length) {
    return { status: "refused", reason: "Fix every row with an error before importing — nothing is imported partially.", validation };
  }

  // What each deadline rests on, read before the transaction opens so the
  // transaction holds only the writes.
  const cited: Array<TaxRuleCited | undefined> = [];
  for (const p of ready) cited.push(p.noRedemption ? undefined : await citeDeadline(p));

  const created = await db.transaction(async (tx) => {
    const out: TaxCertificateRow[] = [];
    for (let i = 0; i < ready.length; i++) {
      const row = await writePreparedTaxCertificate(tx, ready[i], recordedBy, cited[i]);
      if (!row) throw new Error("Insert returned no row");
      out.push(row);
    }
    return out;
  });

  for (const row of created) announceCertAcquired(row);
  return { status: "created", created: created.length };
}
