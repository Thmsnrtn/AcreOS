/**
 * Correcting what was typed on a tax certificate: the amount paid, the sale
 * date, the parcel, the county, the rate, the certificate number and the type.
 *
 *   - The redemption deadline follows the create's own rule
 *     (createTaxCertificate.ts). One RangeMeridian computed is worked out again
 *     from the new sale date. One the customer entered from the county's
 *     records is kept unless they enter another, with where it came from.
 *   - The interest and the redemption amount are computed on every read, so
 *     they follow by themselves.
 *   - What others did stays: a redeemed amount, a notice already made, and the
 *     linked property's own price and date.
 *   - One certificate per state, county, parcel and sale date. A certificate
 *     cancelled only because it was typed wrongly holds that place, so it is
 *     corrected and made active again here; there is never a second row.
 *   - Every correction is written to the audit log in the same transaction, and
 *     a changed deadline to the tax calendar as well.
 *
 * The state cannot be corrected: another state is another set of rules. A
 * certificate in the wrong state is cancelled and added again, and nothing
 * stands in its way because the state is part of the key.
 */
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { auditLog, noteQuietTitleCases, properties, taxCertificates, taxEvents, TAX_CERT_SALE_TYPES, type TaxRuleCited } from "@shared/schema";
import { isCalendarDate } from "@shared/dates/calendar";
import { removeCountySuffix } from "@shared/parcel/countySuffix";
import { normalizeParcelRef } from "@shared/parcel/parcelRef";
import { CORRECTED_FIELD_LABELS, correctedAfterNotice, type CertificateChange, type CertificateCorrection, type CorrectedField, type CorrectionResult } from "@shared/tax/correction";
import { liveProperty } from "../../storage/liveBook";
import { pgErrorCode } from "../../storage/pgErrorCode";
import { clock } from "../../utils/clock";
import { assertWritablePatch } from "../../utils/patch";
import { SAMPLE_APN_PREFIX } from "../onboarding/sampleMarkers";
import { computeRedemptionDeadline, scraTollingHold, STATE_REDEMPTION_RULES } from "../redemptionClock";
import { alertParcel, currentRedemptionAlertKey, realignRedemptionAlerts } from "./redemptionAlerts";
import { deadlineRuleFor, registerRedemptionExpiry } from "./taxEvents";

type CertRow = typeof taxCertificates.$inferSelect;
const AUDIT_ENTITY = "tax_certificate";

/**
 * Strict: a correction is saved on its own, never with a new status or an
 * owner's address. `status: "active"` makes a cancelled certificate active again.
 */
export const certificateCorrectionSchema = z
  .object({
    county: z.string().trim().min(1).max(120).optional(),
    apn: z.string().trim().min(1).max(120).optional(),
    certificateNumber: z.string().trim().min(1).max(120).nullable().optional(),
    saleType: z.enum(TAX_CERT_SALE_TYPES).optional(),
    saleDate: z.string().refine(isCalendarDate, "not a calendar date (YYYY-MM-DD)").optional(),
    purchaseAmountCents: z.number().int().nonnegative().optional(),
    // null clears it: no won rate, so the state's own rate applies.
    bidDownRateBps: z.number().int().min(0).max(10_000).nullable().optional(),
    redemptionDeadline: z.string().refine(isCalendarDate, "not a calendar date (YYYY-MM-DD)").optional(),
    redemptionDeadlineSource: z.string().trim().min(3).max(500).optional(),
    status: z.literal("active").optional(),
  })
  .strict()
  .refine((d) => (d.redemptionDeadline === undefined) === (d.redemptionDeadlineSource === undefined), {
    message: "a redemption deadline you enter needs its source (e.g. the county's certificate or notice), and a source needs the deadline",
    path: ["redemptionDeadlineSource"],
  });
export type CertificateCorrectionInput = z.infer<typeof certificateCorrectionSchema>;

const CORRECTION_KEYS: ReadonlySet<string> = new Set(Object.keys(certificateCorrectionSchema.shape).filter((k) => k !== "status"));
/** Matches a PATCH body that corrects what was typed, whatever else it carries. */
export const certificateCorrectionBody = z.record(z.string(), z.unknown()).refine((body) => Object.keys(body).some((k) => CORRECTION_KEYS.has(k)));

const noRedemptionIn = (state: string) => STATE_REDEMPTION_RULES[state.toUpperCase()]?.interestModel === "no_redemption";
const computedDeadline = (c: CertRow, saleDate: string) =>
  computeRedemptionDeadline({ state: c.state, saleDate, ownerOccupied: c.ownerOccupiedAtSale ?? undefined, scraTolling: c.scraTollingApplied ?? undefined });

/** Whether the customer can type this certificate's deadline: never over one RangeMeridian computes. */
function deadlineIsEntered(c: CertRow): boolean {
  if (noRedemptionIn(c.state)) return false;
  return c.deadlineSource === "operator_entered" || computedDeadline(c, c.saleDate) === null;
}

type Plan =
  | { kind: "refused"; reason: string }
  | { kind: "unchanged" }
  | { kind: "ready"; patch: Partial<CertRow>; changes: CertificateChange[]; deadline: CorrectionResult["deadline"] };

/** Decide a correction. Pure: reads nothing, writes nothing. */
function planCertificateCorrection(c: CertRow, input: CertificateCorrectionInput, today: string): Plan {
  const refused = (reason: string): Plan => ({ kind: "refused", reason });
  const { redemptionDeadline: typedDeadline, redemptionDeadlineSource: _source, status, ...fields } = input;
  const reopen = status === "active" && c.status === "cancelled";
  if (status === "active" && !reopen && c.status !== "active") return refused("Only a cancelled certificate is made active again here. Record any other outcome under Update status.");
  const saleDate = fields.saleDate ?? c.saleDate;
  const saleDateMoved = saleDate !== c.saleDate;
  const noRedemption = noRedemptionIn(c.state);

  if (c.apn.startsWith(SAMPLE_APN_PREFIX) && fields.apn !== undefined && fields.apn !== c.apn) {
    return refused("This is a sample certificate, and its parcel number is how RangeMeridian knows that. Add your own certificate instead.");
  }
  if (saleDateMoved && saleDate > today) return refused("That sale date is in the future. Enter the day the sale was held.");
  if (saleDateMoved && c.status === "redeemed" && c.redeemedAt !== null && saleDate > c.redeemedAt) {
    return refused(`The owner redeemed this certificate on ${c.redeemedAt}, which is before that sale date. Check the sale date, or correct the redemption date first under Update status.`);
  }

  let deadline = c.redemptionDeadline;
  let deadlineSource = c.deadlineSource;
  let outcome: CorrectionResult["deadline"]["outcome"] = "unchanged";
  if (typedDeadline !== undefined) {
    if (!deadlineIsEntered(c)) {
      return refused(
        noRedemption
          ? `RangeMeridian's rule for ${c.state} has no redemption period, so this certificate has no deadline to enter.`
          : "RangeMeridian works this deadline out from the sale date. Correct the sale date and the deadline follows.",
      );
    }
    deadline = typedDeadline;
    deadlineSource = "operator_entered";
    outcome = "entered";
  } else if (saleDateMoved && noRedemption && c.deadlineSource !== "operator_entered") {
    // The create's rule: with no redemption the sale date stands in the column.
    deadline = saleDate;
  } else if (saleDateMoved) {
    const computed = c.deadlineSource === "operator_entered" ? null : computedDeadline(c, saleDate);
    outcome = computed === null ? "kept" : "recomputed";
    if (computed !== null) {
      deadline = computed;
      deadlineSource = "computed_preliminary";
    }
  }
  if (!noRedemption && (saleDateMoved || typedDeadline !== undefined) && deadline < saleDate) {
    return refused(
      outcome === "kept"
        ? `The redemption deadline on record, ${deadline}, is before that sale date. Enter the right deadline too, with where it came from.`
        : "The redemption deadline you entered is before the sale date.",
    );
  }
  const deedHeld = c.status === "deed_obtained" || c.status === "expired_to_deed";
  if (deedHeld && !noRedemption && deadline !== c.redemptionDeadline && deadline >= today) {
    return refused(`The deed is recorded as held, but with that date the owner could still redeem until ${deadline}. Check the date against the county's records. Nothing was changed.`);
  }

  const next: Partial<CertRow> = { ...fields, redemptionDeadline: deadline, ...(reopen ? { status: noRedemption ? ("deed_obtained" as const) : ("active" as const) } : {}) };
  const changes: CertificateChange[] = [];
  for (const field of Object.keys(CORRECTED_FIELD_LABELS) as CorrectedField[]) {
    const to = next[field];
    if (to !== undefined && to !== c[field]) changes.push({ field, from: c[field], to });
  }
  if (changes.length === 0) return { kind: "unchanged" };
  return { kind: "ready", patch: { ...next, deadlineSource }, changes, deadline: { outcome, date: deadline } };
}

/** The property a certificate is linked to, while the customer still has it. */
async function linkedProperty(organizationId: number, propertyId: number | null) {
  if (propertyId === null) return null;
  const { db } = await import("../../db");
  const [row] = await db
    .select({ id: properties.id, apn: properties.apn, county: properties.county, state: properties.state })
    .from(properties)
    .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId), liveProperty()))
    .limit(1);
  return row ?? null;
}

const sameParcel = (a: { state: string; county: string; apn: string }, b: { state: string | null; county: string | null; apn: string | null }): boolean => {
  const [x, y] = [normalizeParcelRef(a), normalizeParcelRef(b)];
  return x.ok && y.ok && x.ref.apn === y.ref.apn && x.ref.county === y.ref.county && x.ref.state === y.ref.state;
};

/** The organization's other certificate for this state, county, parcel and sale date. */
async function certificateAt(organizationId: number, key: { state: string; county: string; apn: string; saleDate: string }, exceptId?: string): Promise<{ id: string; status: CertRow["status"] } | null> {
  const { db } = await import("../../db");
  const [row] = await db
    .select({ id: taxCertificates.id, status: taxCertificates.status })
    .from(taxCertificates)
    .where(
      and(
        eq(taxCertificates.organizationId, organizationId),
        eq(taxCertificates.state, key.state),
        eq(taxCertificates.county, key.county),
        eq(taxCertificates.apn, key.apn),
        eq(taxCertificates.saleDate, key.saleDate),
        exceptId === undefined ? undefined : ne(taxCertificates.id, exceptId),
      ),
    );
  return row ?? null;
}

/** Where a cancelled certificate that is in the way is put right. */
export const CANCELLED_IS_CORRECTED = 'It is marked Cancelled. If it was cancelled because it was typed wrongly, show Cancelled on the redemption clock, open its Clock and press "Correct what was typed": you can fix it there and make it active again.';

/** Why a new certificate could not be added, when one already holds its place. */
export async function alreadyOnTheClock(organizationId: number, key: { state: string; county: string; apn: string; saleDate: string }): Promise<string> {
  const there = await certificateAt(organizationId, key);
  const said = "A certificate already exists for this (state, county, APN, sale date)";
  return there?.status === "cancelled" ? `${said}. ${CANCELLED_IS_CORRECTED}` : said;
}

/** A write refused by the one-certificate-per-parcel-and-sale key. */
export const isDuplicateCertificate = (err: unknown): boolean => pgErrorCode(err) === "23505" || (err instanceof Error && /unique/i.test(err.message));

const CLASH = (status: CertRow["status"] | null) =>
  `You already have another certificate for this parcel, county and sale date${status === "cancelled" ? ", marked Cancelled" : status === "redeemed" ? ", marked Redeemed" : ""}. Nothing was changed. Check the parcel number and the sale date, or correct that certificate instead.`;
const CHANGED_MEANWHILE = "This certificate was changed a moment ago, by someone else or in another window. Nothing was saved. Open it again and check it.";

export type CorrectionOutcome =
  | { kind: "not_found" }
  | { kind: "refused"; reason: string }
  | { kind: "conflict"; reason: string }
  | { kind: "corrected"; certificate: CertRow; correction: CorrectionResult };

export async function correctCertificate(a: {
  organizationId: number;
  certificateId: string;
  input: CertificateCorrectionInput;
  recordedBy: string;
  today: string;
}): Promise<CorrectionOutcome> {
  const { db, withTransaction } = await import("../../db");
  const mine = and(eq(taxCertificates.id, a.certificateId), eq(taxCertificates.organizationId, a.organizationId));
  const [before] = await db.select().from(taxCertificates).where(mine).limit(1);
  if (!before) return { kind: "not_found" };

  const plan = planCertificateCorrection(before, a.input, a.today);
  if (plan.kind === "refused") return plan;
  if (plan.kind === "unchanged") return { kind: "refused", reason: "Nothing was changed: every value is the same as before." };
  const { patch, changes, deadline } = plan;
  const moved = (f: CorrectedField) => changes.some((c) => c.field === f);
  const after = { ...before, ...patch };
  const parcelMoved = moved("county") || moved("apn");

  const property = await linkedProperty(a.organizationId, before.propertyId);
  if (parcelMoved && property && !sameParcel(after, property)) {
    return {
      kind: "refused",
      reason: `This certificate is linked to your property APN ${property.apn}, ${removeCountySuffix(property.county ?? "")} County. It can only be corrected to that property's own parcel number and county. If the property has them wrong too, correct the property first, then this certificate.`,
    };
  }
  if (parcelMoved || moved("saleDate")) {
    const other = await certificateAt(a.organizationId, after, before.id);
    if (other) return { kind: "conflict", reason: CLASH(other.status) };
  }

  // A new date rests on a rule, and the county's procedure is part of what a
  // computed one is cited to, so a new county is cited again as well.
  const cites = moved("redemptionDeadline") || deadline.outcome === "entered" || (moved("county") && after.deadlineSource === "computed_preliminary");
  const ruleCited: TaxRuleCited | null =
    cites && !noRedemptionIn(before.state)
      ? await deadlineRuleFor(a.organizationId, { state: after.state, county: after.county, saleDate: after.saleDate, deadline: after.redemptionDeadline }, after.deadlineSource ?? "computed_preliminary", a.input.redemptionDeadlineSource)
      : null;

  const at = clock.now();
  const todayUtc = at.toISOString().slice(0, 10);
  const { storage } = await import("../../storage");
  try {
    return await withTransaction(async (tx): Promise<CorrectionOutcome> => {
      const [fresh] = await tx.select({ updatedAt: taxCertificates.updatedAt }).from(taxCertificates).where(mine).for("update");
      if (!fresh) return { kind: "not_found" };
      if (fresh.updatedAt.getTime() !== before.updatedAt.getTime()) return { kind: "conflict", reason: CHANGED_MEANWHILE };
      const [certificate] = await tx.update(taxCertificates).set(assertWritablePatch({ ...patch, updatedAt: at }, "taxCertificates.correct")).where(mine).returning();

      if (ruleCited) {
        await registerRedemptionExpiry(tx, {
          organizationId: a.organizationId,
          certificateId: before.id,
          date: after.redemptionDeadline,
          ruleCited,
          recordedBy: a.recordedBy,
          detail: { replaced: before.redemptionDeadline, certificateCorrected: true },
        });
      }
      await realignRedemptionAlerts(tx, a.organizationId, {
        id: before.id,
        deadline: after.redemptionDeadline,
        current:
          after.status === "active"
            ? currentRedemptionAlertKey({ id: before.id, deadline: after.redemptionDeadline, todayIso: todayUtc, lapsed: after.redemptionDeadline < a.today && scraTollingHold(after.scraTollingApplied) === null })
            : null,
        parcelWas: alertParcel(before),
        parcelIs: alertParcel(after),
      });
      // A quiet-title case carries its own copy of the certificate's parcel.
      const cases = parcelMoved
        ? await tx
            .update(noteQuietTitleCases)
            .set({ county: after.county, apn: after.apn, updatedAt: at })
            .where(and(eq(noteQuietTitleCases.organizationId, a.organizationId), eq(noteQuietTitleCases.certificateId, before.id)))
            .returning({ id: noteQuietTitleCases.id })
        : [];
      const entry = await storage.createAuditLogEntry(
        {
          organizationId: a.organizationId,
          userId: a.recordedBy,
          action: "update",
          entityType: AUDIT_ENTITY,
          changes: {
            before: Object.fromEntries(changes.map((c) => [c.field, c.from])),
            after: Object.fromEntries(changes.map((c) => [c.field, c.to])),
            fields: changes.map((c) => c.field),
          },
          // The entry's own entity id is a number and a certificate's is not.
          metadata: { certificateId: before.id, correctedOn: a.today },
        },
        tx,
      );

      const correction: CertificateCorrection = { at: (entry.createdAt ?? at).toISOString(), on: a.today, changes };
      const notices = await tx
        .select({ eventDate: taxEvents.eventDate, recordedAt: taxEvents.recordedAt })
        .from(taxEvents)
        .where(and(eq(taxEvents.organizationId, a.organizationId), eq(taxEvents.certificateId, before.id), eq(taxEvents.eventType, "redemption_notice_recorded")))
        .orderBy(asc(taxEvents.eventDate));
      const old = notices.filter((n) => correctedAfterNotice({ eventDate: n.eventDate, recordedAt: n.recordedAt.toISOString() }, [correction]) !== null);
      return {
        kind: "corrected",
        certificate,
        correction: {
          changes,
          deadline,
          noticesWithOldFacts: { count: old.length, lastSentOn: old.at(-1)?.eventDate ?? null },
          propertyKeepsOwnFigures: property !== null && (moved("purchaseAmountCents") || moved("saleDate")),
          quietTitleCaseUpdated: cases.length > 0,
        },
      };
    });
  } catch (err) {
    // Lost a race to the key after the check above: the transaction rolled back.
    if (isDuplicateCertificate(err)) return { kind: "conflict", reason: CLASH(null) };
    throw err;
  }
}

/** Every correction made to one certificate, oldest first. */
export async function certificateCorrections(organizationId: number, certificateId: string): Promise<CertificateCorrection[]> {
  const { db } = await import("../../db");
  const rows = await db
    .select({ changes: auditLog.changes, metadata: auditLog.metadata, createdAt: auditLog.createdAt })
    .from(auditLog)
    .where(and(eq(auditLog.organizationId, organizationId), eq(auditLog.entityType, AUDIT_ENTITY), sql`${auditLog.metadata}->>'certificateId' = ${certificateId}`))
    .orderBy(asc(auditLog.id));
  return rows.map((r) => {
    const on = String(r.metadata?.correctedOn);
    return {
      at: r.createdAt?.toISOString() ?? `${on}T00:00:00.000Z`,
      on,
      changes: (r.changes?.fields ?? []).map((f) => ({ field: f as CorrectedField, from: r.changes?.before?.[f] ?? null, to: r.changes?.after?.[f] ?? null })),
    };
  });
}

/** What the correction form needs beside the certificate's own fields. */
export async function correctionContext(organizationId: number, c: CertRow) {
  const property = await linkedProperty(organizationId, c.propertyId);
  return {
    deadlineIsEntered: deadlineIsEntered(c),
    noRedemption: noRedemptionIn(c.state),
    linkedProperty: property && { id: property.id, apn: property.apn, county: removeCountySuffix(property.county ?? "") },
  };
}
