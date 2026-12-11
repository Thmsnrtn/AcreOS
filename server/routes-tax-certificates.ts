/**
 * Tax certificates — the redemption-clock surface (TD-2).
 *
 * Marcus's deal-killer. The math behind the clock comes from
 * services/redemptionClock.ts; this module exposes:
 *
 *   GET    /api/tax-certificates                — sorted by deadline asc
 *   POST   /api/tax-certificates                — create (computes deadline)
 *   GET    /api/tax-certificates/:id            — detail + live amount
 *   PATCH  /api/tax-certificates/:id            — update status / mark redeemed
 *   GET    /api/tax-certificates/:id/redemption-amount?asOf=YYYY-MM-DD
 *                                                 — payoff calculator
 *   DELETE /api/tax-certificates/:id            — remove (county error etc)
 */

import type { Express, Response } from "express";
import { z } from "zod";
import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "./db";
import {
  taxCertificates,
  TAX_CERT_SALE_TYPES,
  TAX_CERT_STATUSES,
} from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requireRole } from "./middleware/roleGuard";
import { Errors, sendError } from "./utils/errors";
import { logger } from "./utils/logger";
import {
  computeRedemptionDeadline,
  computeRedemptionAmount,
  scraTollingHold,
  STATE_REDEMPTION_RULES,
} from "./services/redemptionClock";
import {
  emitCertAcquired,
  emitCertRedeemed,
  type CertEventRow,
} from "./services/certificateEvents";
import { clock } from "./utils/clock";
import { isCalendarDate } from "@shared/dates/calendar";
import { routeParam } from "./utils/routeParams";

// Build the CertEventRow slice the workflow emitters need from a full
// tax_certificates row. Real columns only — the `date` columns come back as
// ISO strings.
function certEventRowFrom(row: typeof taxCertificates.$inferSelect): CertEventRow {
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

import { deadlineBasisOf, REDEMPTION_CLOCK_ROLES } from "./services/tax/certificateClock";

import { ledgerEntrySchema, happenedOnOf } from "./services/tax/ledgerEntryInput";

const addressSchema = z
  .object({
    line1: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    zip: z.string().optional(),
  })
  .passthrough();

const createSchema = z.object({
  state: z.string().length(2),
  county: z.string().min(1).max(120),
  apn: z.string().min(1).max(120),
  certificateNumber: z.string().max(120).optional(),
  saleType: z.enum(TAX_CERT_SALE_TYPES),
  saleDate: z.string().min(1),
  purchaseAmountCents: z.number().int().nonnegative(),
  bidDownRateBps: z.number().int().min(0).max(10_000).optional(),
  ownerName: z.string().max(240).optional(),
  ownerAddress: addressSchema.optional(),
  ownerOccupiedAtSale: z.boolean().optional(),
  scraTollingApplied: z.boolean().optional(),
  listingId: z.number().int().positive().optional(),
  propertyId: z.number().int().positive().optional(),
  notes: z.string().max(8_000).optional(),
  // The county's own redemption deadline, for a state AcreOS has no encoded
  // rule for (or whose deadline runs from an event AcreOS cannot date). Never
  // used to override a computed deadline; always paired with where it came from.
  redemptionDeadline: z.string().refine(isCalendarDate, "not a calendar date (YYYY-MM-DD)").optional(),
  redemptionDeadlineSource: z.string().trim().min(3).max(500).optional(),
}).refine((d) => (d.redemptionDeadline === undefined) === (d.redemptionDeadlineSource === undefined), {
  message: "a redemption deadline you enter needs its source (e.g. the county's certificate or notice), and a source needs the deadline",
  path: ["redemptionDeadlineSource"],
});

const patchSchema = z.object({
  status: z.enum(TAX_CERT_STATUSES).optional(),
  redeemedAt: z.string().optional(),
  redeemedAmountCents: z.number().int().nonnegative().optional(),
  ownerOccupiedAtSale: z.boolean().optional(),
  scraTollingApplied: z.boolean().optional(),
  bidDownRateBps: z.number().int().min(0).max(10_000).optional(),
  ownerName: z.string().max(240).optional(),
  ownerAddress: addressSchema.optional(),
  notes: z.string().max(8_000).optional(),
});

export function registerTaxCertificateRoutes(app: Express): void {
  // The role set lives with the clock (REDEMPTION_CLOCK_ROLES) so Today's
  // first-certificate CTA offers the clock to exactly the roles allowed in.
  const ownerOrAdmin = requireRole([...REDEMPTION_CLOCK_ROLES]);

  // ── List ──────────────────────────────────────────────────────────────────
  // Default sort: redemption_deadline ASC so closest-to-expiry leads. Marcus:
  // "Cards with: parcel, certificate number, redemption date, days remaining,
  // current redemption amount, redeemer-of-record. Sort by days-remaining
  // ascending."
  app.get(
    "/api/tax-certificates",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const status = typeof req.query.status === "string" ? req.query.status : "active";
        const stateFilter = typeof req.query.state === "string" ? req.query.state.toUpperCase() : undefined;

        const conditions = [eq(taxCertificates.organizationId, orgId)];
        if ((TAX_CERT_STATUSES as readonly string[]).includes(status)) {
          conditions.push(eq(taxCertificates.status, status as any));
        }
        if (stateFilter && /^[A-Z]{2}$/.test(stateFilter)) {
          conditions.push(eq(taxCertificates.state, stateFilter));
        }

        const rows = await db
          .select()
          .from(taxCertificates)
          .where(and(...conditions))
          .orderBy(asc(taxCertificates.redemptionDeadline))
          .limit(500);

        // Decorate each row with a live redemption-amount snapshot so the
        // dashboard renders the running total without N+1 calls from the
        // client.
        const today = clock.now().toISOString().slice(0, 10);
        const decorated = rows.map((row) => {
          const amt = computeRedemptionAmount({
            state: row.state,
            saleDate: row.saleDate as unknown as string,
            asOfDate: today,
            purchaseAmountCents: row.purchaseAmountCents,
            bidDownRateBps: row.bidDownRateBps ?? undefined,
            ownerOccupied: row.ownerOccupiedAtSale ?? undefined,
          });
          const deadline = new Date(row.redemptionDeadline as unknown as string);
          const daysRemaining = Math.ceil(
            (deadline.getTime() - new Date(today).getTime()) / 86_400_000,
          );
          return {
            ...row,
            currentRedemptionAmountCents: amt.totalRedemptionCents,
            currentInterestCents: amt.interestCents,
            appliedRateBps: amt.appliedRateBps,
            modelUsed: amt.modelUsed,
            amountRefusalReason: amt.refusalReason,
            preliminary: amt.preliminary,
            daysRemaining,
          };
        });

        return res.json({
          certificates: decorated,
          asOf: today,
          // Surface the rule-coverage state so the UI can show a banner
          // when *any* rendered certificate uses preliminary math.
          rulesAttorneyReviewed: false,
        });
      } catch (err) {
        logger.error("taxCertificates.list failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Detail ────────────────────────────────────────────────────────────────
  app.get(
    "/api/tax-certificates/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const [row] = await db
          .select()
          .from(taxCertificates)
          .where(and(eq(taxCertificates.id, routeParam(req.params.id)), eq(taxCertificates.organizationId, orgId)))
          .limit(1);
        if (!row) return Errors.notFound(res, "Certificate");

        const today = clock.now().toISOString().slice(0, 10);
        const amt = computeRedemptionAmount({
          state: row.state,
          saleDate: row.saleDate as unknown as string,
          asOfDate: today,
          purchaseAmountCents: row.purchaseAmountCents,
          bidDownRateBps: row.bidDownRateBps ?? undefined,
          ownerOccupied: row.ownerOccupiedAtSale ?? undefined,
        });

        const rule = STATE_REDEMPTION_RULES[row.state];
        return res.json({
          certificate: row,
          redemptionAmount: amt,
          stateRule: rule
            ? {
                citation: rule.citation,
                attorneyReviewedAt: rule.attorneyReviewedAt,
                attorneyReviewedBy: rule.attorneyReviewedBy,
                interestModel: rule.interestModel,
                redemptionPeriodMonths: rule.redemptionPeriodMonths,
                redemptionPeriodMonthsOwnerOccupied: rule.redemptionPeriodMonthsOwnerOccupied,
              }
            : null,
        });
      } catch (err) {
        logger.error("taxCertificates.get failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── The redemption clock for one certificate (V-Tax-1 T2b) ─────────────────
  // Deadline with the rule it rests on, countdown, the 90/30/7 alert dates,
  // the next action, the improve/market lock with what clears it, the capital
  // tied up, marketability in AcreOS, and a cross-check against the county's
  // procedure object. Pure rule: shared/tax/clock.ts.
  app.get(
    "/api/tax-certificates/:id/clock",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const [row] = await db
          .select()
          .from(taxCertificates)
          .where(and(eq(taxCertificates.id, routeParam(req.params.id)), eq(taxCertificates.organizationId, orgId)))
          .limit(1);
        if (!row) return Errors.notFound(res, "Certificate");
        const { clockForCertificate } = await import("./services/tax/certificateClock");
        res.json(await clockForCertificate(orgId, row));
      } catch (err) {
        logger.error("taxCertificates.clock failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Ledger (V-Tax-1 T3b) ──────────────────────────────────────────────────
  // GET: the position's ledger — lien amount, rate, deadline and its basis,
  // subsequent taxes paid, interest (encoded states only), notices recorded,
  // the foreclosure-filing deadline. POST: record one entry, with its source.
  // A paid tax, a sent notice or a sale date in the future has not happened.
  app.get(
    "/api/tax-certificates/:id/ledger",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const { latestTaxEvents } = await import("./services/tax/taxEvents");
        const { buildCertificateLedger } = await import("./services/tax/certificateLedger");
        const events = await latestTaxEvents(orgId, routeParam(req.params.id));
        const ledger = await buildCertificateLedger(orgId, routeParam(req.params.id), deadlineBasisOf(events.redemption_expiry?.ruleCited ?? null));
        if (!ledger) return Errors.notFound(res, "Certificate");
        res.json({ ledger });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/tax-certificates/:id/ledger",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parsed = ledgerEntrySchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        const e = parsed.data;
        const today = clock.now().toISOString().slice(0, 10);
        const happenedOn = happenedOnOf(e);
        if (happenedOn && happenedOn > today) {
          return Errors.unprocessable(res, "That date is in the future — record a payment or a notice once it has happened.");
        }
        const { recordLedgerEntry, buildCertificateLedger } = await import("./services/tax/certificateLedger");
        const recorded = await recordLedgerEntry(orgId, routeParam(req.params.id), e, req.user?.id ?? "unknown");
        if (!recorded) return Errors.notFound(res, "Certificate");
        const { latestTaxEvents } = await import("./services/tax/taxEvents");
        const events = await latestTaxEvents(orgId, routeParam(req.params.id));
        res.json({ ledger: await buildCertificateLedger(orgId, routeParam(req.params.id), deadlineBasisOf(events.redemption_expiry?.ruleCited ?? null)) });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // ── The statutory redemption notice, on the rail (P3-2 transplant, T-P1) ──
  // Drafted in-product from the certificate record and — on the mail lanes —
  // sent through the Settlement & Documents Rail, which records the send in
  // the certificate ledger from the provider's receipt. Fail-closed: no
  // recorded county notice requirements, no determinable amount, or no
  // complete owner address refuses with the reason, and nothing is sent or
  // recorded as sent. `download` drafts only.
  app.post(
    "/api/tax-certificates/:id/redemption-notice",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const parsed = z
          .object({
            delivery: z.enum(["download", "mail", "certified_mail"]).default("certified_mail"),
            // The county's own redemption figure, for a state AcreOS has no
            // encoded rule for. Supplied with its source or not at all —
            // the same operator-entered discipline as the deadline.
            redemptionAmountCents: z.number().int().positive().optional(),
            redemptionAmountSource: z.string().trim().min(3).max(500).optional(),
          })
          .refine((d) => (d.redemptionAmountCents === undefined) === (d.redemptionAmountSource === undefined), {
            message: "a redemption amount you supply needs its source (e.g. the county's payoff quote), and a source needs the amount",
            path: ["redemptionAmountSource"],
          })
          .safeParse(req.body ?? {});
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        const { sendTaxRedemptionNotice, TaxNoticeRefusedError } = await import("./services/settlementRail/taxNotice");
        const { railDeliveryHttpError } = await import("./services/settlementRail/delivery");
        try {
          const result = await sendTaxRedemptionNotice({
            organizationId: getOrganizationId(req),
            certificateId: routeParam(req.params.id),
            lane: parsed.data.delivery,
            recordedByUserId: req.user?.id ?? "unknown",
            operatorAmountCents: parsed.data.redemptionAmountCents ?? null,
            operatorAmountSource: parsed.data.redemptionAmountSource ?? null,
          });
          if (parsed.data.delivery === "download") {
            res.setHeader("Content-Type", "application/pdf");
            res.setHeader("Content-Disposition", `attachment; filename="${result.artifact.filename}"`);
            return res.send(result.artifact.pdf);
          }
          return res.json({
            delivery: result.delivery,
            notice: { redemptionDeadline: result.redemptionDeadline, deadlineBasis: result.deadlineBasis, amountCents: result.amountCents },
          });
        } catch (err) {
          if (err instanceof TaxNoticeRefusedError) {
            return err.reason === "certificate_not_found"
              ? Errors.notFound(res, "Certificate")
              : Errors.unprocessable(res, err.message, { reason: err.reason });
          }
          // A mail-lane refusal or claim conflict (T-DEF-2): the lane's own
          // reason and words as a 4xx — never a bare 500 for a send that
          // was refused before (or in conflict at) the provider boundary.
          const railError = railDeliveryHttpError(err);
          if (railError) return sendError(res, railError.status, railError.code, railError.message, { reason: railError.reason });
          throw err;
        }
      } catch (err) {
        logger.error("taxCertificates.redemptionNotice failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── The exit to Land (V-Tax-1 T4b, founder decision 2026-10-29) ───────────
  // An OPERATOR action, available only once the deed is held: links the org's
  // property for the same parcel, or creates one as owned, and the
  // certificate's tax history goes with it. Acreage is stated, never invented.
  app.post(
    "/api/tax-certificates/:id/move-to-land",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const parsed = z
          .object({
            sizeAcres: z
              .object({ value: z.string().regex(/^\d+(\.\d+)?$/).refine((v) => Number(v) > 0, "acreage must be positive"), source: z.string().trim().min(1).max(500) })
              .nullable()
              .optional(),
          })
          .safeParse(req.body ?? {});
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        const { moveToLand } = await import("./services/tax/landExit");
        const r = await moveToLand(getOrganizationId(req), routeParam(req.params.id), req.user?.id ?? "unknown", { sizeAcres: parsed.data.sizeAcres ?? null });
        if (r.status === "not_found") return Errors.notFound(res, "Certificate");
        if (r.status === "not_ready") return Errors.unprocessable(res, `Not yet: ${r.reason}.`, { phase: r.phase });
        if (r.status === "invalid_parcel") return Errors.unprocessable(res, r.reason);
        if (r.status === "needs_acreage") return Errors.unprocessable(res, r.reason, { needsAcreage: true });
        res.json(r);
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // The tax history a Land property carries: each position's clock, calendar
  // and bids, and what the positions have cost so far (an input to the next offer).
  app.get(
    "/api/properties/:id/tax-history",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const propertyId = parseInt(routeParam(req.params.id), 10);
        if (Number.isNaN(propertyId)) return Errors.badRequest(res, "Invalid property id");
        const { propertyTaxHistory } = await import("./services/tax/landExit");
        const history = await propertyTaxHistory(getOrganizationId(req), propertyId);
        if (!history) return Errors.notFound(res, "Property");
        res.json({ history });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // ── Create ────────────────────────────────────────────────────────────────
  app.post(
    "/api/tax-certificates",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parsed = createSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        const data = parsed.data;

        // Compute the redemption deadline at insert time. Per-state anchor
        // logic + owner-occupied modifier handled in the service.
        const deadline = computeRedemptionDeadline({
          state: data.state,
          saleDate: data.saleDate,
          ownerOccupied: data.ownerOccupiedAtSale,
          scraTolling: data.scraTollingApplied,
        });

        // Three different situations, never conflated (founder decision
        // 2026-10-28). Until then a null deadline — for ANY reason — recorded
        // the certificate as 'deed_obtained' with the sale date as its
        // deadline: a lien in any of the 41 states with no encoded rule was
        // shown as an owned deed whose redemption period had already run.
        //   1. The encoded rule says there is no redemption (NC): the
        //      certificate is the deed; the sale date stands in the NOT NULL
        //      column and the status says why.
        //   2. A deadline was computed from the encoded rule.
        //   3. No deadline can be computed (no rule, or one that runs from an
        //      event AcreOS cannot date): only the county's own deadline,
        //      entered with its source, is recorded — otherwise refuse.
        const rule = STATE_REDEMPTION_RULES[data.state.toUpperCase()];
        const noRedemption = rule?.interestModel === "no_redemption";
        let recordedDeadline: string;
        let deadlineSource: "computed_preliminary" | "operator_entered" = "computed_preliminary";
        let notes = data.notes ?? null;
        if (noRedemption) {
          recordedDeadline = data.saleDate;
        } else if (deadline !== null) {
          recordedDeadline = deadline;
        } else if (data.redemptionDeadline && data.redemptionDeadlineSource) {
          deadlineSource = "operator_entered";
          if (data.redemptionDeadline < data.saleDate) {
            return Errors.badRequest(res, "The redemption deadline you entered is before the sale date.");
          }
          recordedDeadline = data.redemptionDeadline;
          const line = `Redemption deadline entered by the operator (AcreOS has no rule to compute it). Source: ${data.redemptionDeadlineSource}`;
          notes = notes ? `${notes}\n${line}` : line;
        } else {
          return Errors.badRequest(
            res,
            rule
              ? `The ${data.state.toUpperCase()} redemption deadline runs from an event AcreOS cannot date (${rule.deadlineAnchor.replace(/_/g, " ")}). Enter the deadline from the county's records, with its source.`
              : `AcreOS has no encoded redemption rule for ${data.state.toUpperCase()}, so it cannot compute the deadline and will not guess one. Enter the deadline from the county's records, with its source.`,
            { needs: ["redemptionDeadline", "redemptionDeadlineSource"] },
          );
        }
        const initialStatus = noRedemption ? "deed_obtained" : "active";

        const [row] = await db
          .insert(taxCertificates)
          .values({
            organizationId: orgId,
            state: data.state.toUpperCase(),
            county: data.county,
            apn: data.apn,
            certificateNumber: data.certificateNumber ?? null,
            saleType: data.saleType,
            saleDate: data.saleDate,
            purchaseAmountCents: data.purchaseAmountCents,
            bidDownRateBps: data.bidDownRateBps ?? null,
            ownerName: data.ownerName ?? null,
            ownerAddress: data.ownerAddress ?? null,
            ownerOccupiedAtSale: data.ownerOccupiedAtSale ?? null,
            scraTollingApplied: data.scraTollingApplied ?? null,
            listingId: data.listingId ?? null,
            propertyId: data.propertyId ?? null,
            redemptionDeadline: recordedDeadline,
            deadlineSource,
            status: initialStatus,
            notes,
          })
          .returning();
        if (!row) return Errors.internal(res, new Error("Insert returned no row"));
        // Register the expiry on the tax calendar, citing what it rests on.
        if (!noRedemption) {
          const { deadlineRuleFor, registerRedemptionExpiry } = await import("./services/tax/taxEvents");
          await registerRedemptionExpiry(db, {
            organizationId: orgId,
            certificateId: row.id,
            date: recordedDeadline,
            ruleCited: await deadlineRuleFor(orgId, { state: row.state, county: row.county, saleDate: row.saleDate as unknown as string, deadline: recordedDeadline }, deadlineSource, data.redemptionDeadlineSource),
            recordedBy: req.user?.id ?? "unknown",
          });
        }
        // A certificate create IS the genuine cert.acquired event — fire the
        // acquired-kickoff workflow lane. Fire-and-forget; never blocks the 201.
        emitCertAcquired(certEventRowFrom(row));
        return res.status(201).json({ certificate: row });
      } catch (err) {
        if (err instanceof Error && /unique/i.test(err.message)) {
          return Errors.badRequest(res, "A certificate already exists for this (state, county, APN, sale date)");
        }
        logger.error("taxCertificates.create failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Patch ─────────────────────────────────────────────────────────────────
  app.patch(
    "/api/tax-certificates/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parsed = patchSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());

        const update: Partial<typeof taxCertificates.$inferInsert> = {
          ...parsed.data,
          updatedAt: clock.now(),
        };

        // Unconditional pre-image status capture, read BEFORE the update so a
        // genuine transition INTO "redeemed" can be detected for the redeemed-
        // payoff workflow lane (a status edit that was already "redeemed" is a
        // no-op in the emitter).
        const [preImage] = await db
          .select({ status: taxCertificates.status, redemptionDeadline: taxCertificates.redemptionDeadline, scraTollingApplied: taxCertificates.scraTollingApplied })
          .from(taxCertificates)
          .where(and(eq(taxCertificates.id, routeParam(req.params.id)), eq(taxCertificates.organizationId, orgId)))
          .limit(1);
        if (!preImage) return Errors.notFound(res, "Certificate");
        const beforeStatus = preImage.status;

        // A deed is not held while the owner can still redeem (V-Tax-1 T2b):
        // the clock reads deed_obtained / expired_to_deed as "deed held", and
        // the quiet-title and redeemable-deed gates read the clock, so this
        // status may not be asserted before the county's deadline has run.
        // SCRA hold first (TAX-01): a tolled certificate's date may already
        // have passed on paper, but in law it has not run — the hold reason,
        // not the date message, is the true one.
        const deadline = preImage.redemptionDeadline as unknown as string;
        const today = clock.now().toISOString().slice(0, 10);
        if (parsed.data.status === "deed_obtained" || parsed.data.status === "expired_to_deed") {
          const scraHold = scraTollingHold(preImage.scraTollingApplied);
          if (scraHold) {
            return Errors.unprocessable(res, scraHold, { scraTolled: true });
          }
          if (deadline >= today) {
            return Errors.unprocessable(res, `Still redeemable until ${deadline}. The deed is not held until redemption has expired.`, { redeemableUntil: deadline });
          }
        }

        // If marking redeemed and amount not specified, snapshot the live
        // computed amount as of the redeemedAt date so the running total
        // is captured at the moment of redemption. Marcus: "the redemption
        // amount calculation matches the county clerk's calculation to the
        // cent" — this snapshot is what any future audit reconciles
        // against.
        if (parsed.data.status === "redeemed" && parsed.data.redeemedAmountCents === undefined) {
          const [row] = await db
            .select()
            .from(taxCertificates)
            .where(and(eq(taxCertificates.id, routeParam(req.params.id)), eq(taxCertificates.organizationId, orgId)))
            .limit(1);
          if (row) {
            const asOf = parsed.data.redeemedAt ?? clock.now().toISOString().slice(0, 10);
            const amt = computeRedemptionAmount({
              state: row.state,
              saleDate: row.saleDate as unknown as string,
              asOfDate: asOf,
              purchaseAmountCents: row.purchaseAmountCents,
              bidDownRateBps: row.bidDownRateBps ?? undefined,
              ownerOccupied: row.ownerOccupiedAtSale ?? undefined,
            });
            // No encoded rule → no computed amount; the snapshot stays empty
            // (unknown) rather than recording a guessed figure. The operator
            // can PATCH the amount the county actually collected.
            if (amt.totalRedemptionCents !== null) update.redeemedAmountCents = amt.totalRedemptionCents;
            if (!update.redeemedAt) update.redeemedAt = asOf;
          }
        }

        const [row] = await db
          .update(taxCertificates)
          .set(update)
          .where(and(eq(taxCertificates.id, routeParam(req.params.id)), eq(taxCertificates.organizationId, orgId)))
          .returning();
        if (!row) return Errors.notFound(res, "Certificate");
        // Fire the redeemed-payoff workflow lane ONLY on a genuine
        // active→redeemed transition. Fire-and-forget; never blocks the response.
        emitCertRedeemed(beforeStatus, certEventRowFrom(row));
        return res.json({ certificate: row });
      } catch (err) {
        logger.error("taxCertificates.patch failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Live redemption amount calculator ─────────────────────────────────────
  app.get(
    "/api/tax-certificates/:id/redemption-amount",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const asOf = (req.query.asOf as string | undefined) ?? clock.now().toISOString().slice(0, 10);
        const [row] = await db
          .select()
          .from(taxCertificates)
          .where(and(eq(taxCertificates.id, routeParam(req.params.id)), eq(taxCertificates.organizationId, orgId)))
          .limit(1);
        if (!row) return Errors.notFound(res, "Certificate");

        const amt = computeRedemptionAmount({
          state: row.state,
          saleDate: row.saleDate as unknown as string,
          asOfDate: asOf,
          purchaseAmountCents: row.purchaseAmountCents,
          bidDownRateBps: row.bidDownRateBps ?? undefined,
          ownerOccupied: row.ownerOccupiedAtSale ?? undefined,
        });
        return res.json(amt);
      } catch (err) {
        logger.error("taxCertificates.amount failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Delete ────────────────────────────────────────────────────────────────
  app.delete(
    "/api/tax-certificates/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const [row] = await db
          .delete(taxCertificates)
          .where(and(eq(taxCertificates.id, routeParam(req.params.id)), eq(taxCertificates.organizationId, orgId)))
          .returning();
        if (!row) return Errors.notFound(res, "Certificate");
        return res.json({ deleted: true });
      } catch (err) {
        logger.error("taxCertificates.delete failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Aggregate dashboard endpoint ─────────────────────────────────────────
  // Returns counts by status + deadline buckets for the /redemption-clock
  // page header. Single round-trip instead of computing client-side.
  app.get(
    "/api/tax-certificates/dashboard/summary",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const today = clock.now().toISOString().slice(0, 10);
        const in30 = new Date(clock.nowMs() + 30 * 86_400_000).toISOString().slice(0, 10);
        const in90 = new Date(clock.nowMs() + 90 * 86_400_000).toISOString().slice(0, 10);

        const [{ active = 0 } = {}] = await db
          .select({ active: sql<number>`COUNT(*)::int` })
          .from(taxCertificates)
          .where(and(eq(taxCertificates.organizationId, orgId), eq(taxCertificates.status, "active")));

        const [{ overdue = 0 } = {}] = await db
          .select({ overdue: sql<number>`COUNT(*)::int` })
          .from(taxCertificates)
          .where(and(
            eq(taxCertificates.organizationId, orgId),
            eq(taxCertificates.status, "active"),
            sql`${taxCertificates.redemptionDeadline} < ${today}`,
          ));

        const [{ within30 = 0 } = {}] = await db
          .select({ within30: sql<number>`COUNT(*)::int` })
          .from(taxCertificates)
          .where(and(
            eq(taxCertificates.organizationId, orgId),
            eq(taxCertificates.status, "active"),
            sql`${taxCertificates.redemptionDeadline} BETWEEN ${today} AND ${in30}`,
          ));

        const [{ within90 = 0 } = {}] = await db
          .select({ within90: sql<number>`COUNT(*)::int` })
          .from(taxCertificates)
          .where(and(
            eq(taxCertificates.organizationId, orgId),
            eq(taxCertificates.status, "active"),
            sql`${taxCertificates.redemptionDeadline} BETWEEN ${today} AND ${in90}`,
          ));

        const [{ totalCapital = 0 } = {}] = await db
          .select({ totalCapital: sql<number>`COALESCE(SUM(${taxCertificates.purchaseAmountCents}), 0)::bigint` })
          .from(taxCertificates)
          .where(and(eq(taxCertificates.organizationId, orgId), eq(taxCertificates.status, "active")));

        return res.json({
          asOf: today,
          activeCount: Number(active),
          overdueCount: Number(overdue),
          within30Count: Number(within30),
          within90Count: Number(within90),
          totalCapitalCents: Number(totalCapital),
        });
      } catch (err) {
        logger.error("taxCertificates.dashboard failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );
}
