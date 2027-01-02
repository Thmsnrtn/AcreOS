/**
 * Tax certificates — the redemption-clock surface (TD-2).
 *
 * Marcus's deal-killer. The math behind the clock comes from
 * services/redemptionClock.ts; this module exposes:
 *
 *   GET    /api/tax-certificates                — sorted by deadline asc, a page at a time
 *   POST   /api/tax-certificates                — create (computes deadline)
 *   POST   /api/tax-certificates/import/preview — bulk CSV rows: judge each, write nothing
 *   POST   /api/tax-certificates/import         — bulk CSV rows: all or nothing, one transaction
 *   GET    /api/tax-certificates/:id            — detail + live amount
 *   PATCH  /api/tax-certificates/:id            — update status / mark redeemed,
 *                                                 or correct what was typed
 *   GET    /api/tax-certificates/:id/redemption-amount?asOf=YYYY-MM-DD
 *                                                 — payoff calculator
 *   POST   /api/tax-certificates/:id/ledger/:entryId/correction
 *                                                 — take a mistyped later-tax payment off
 *   DELETE /api/tax-certificates/:id            — remove (county error etc)
 */

import type { Express, Response } from "express";
import { z } from "zod";
import { and, asc, eq, ilike, or, sql } from "drizzle-orm";
import { db } from "./db";
import {
  taxCertificates,
  TAX_CERT_STATUSES,
} from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requireRole } from "./middleware/roleGuard";
import { Errors, sendError } from "./utils/errors";
import { logger } from "./utils/logger";
import { scraTollingHold, STATE_REDEMPTION_RULES } from "./services/redemptionClock";
import { certificateRedemptionAmount, certificateStanding, redemptionAmountAsOf } from "./services/tax/certificateStanding";
import { addDaysIso, isCalendarDate } from "@shared/dates/calendar";
import { removeCountySuffix } from "@shared/parcel/countySuffix";
import { emitCertRedeemed } from "./services/certificateEvents";
import {
  announceCertAcquired,
  certEventRowFrom,
  completeOwnerAddressSchema,
  createTaxCertificateSchema,
  importTaxCertificates,
  prepareTaxCertificate,
  TAX_CERT_IMPORT_MAX_ROWS,
  validateTaxCertificateImport,
  writePreparedTaxCertificate,
} from "./services/tax/createTaxCertificate";
import { clock } from "./utils/clock";
import { zoneTodayIso } from "./utils/orgToday";
import { routeParam } from "./utils/routeParams";

import { deadlineBasisOf, REDEMPTION_CLOCK_ROLES } from "./services/tax/certificateClock";
import { resolveRedemptionAlerts } from "./services/tax/redemptionAlerts";
import { alreadyOnTheClock, certificateCorrectionBody, certificateCorrectionSchema, correctCertificate, correctionContext, isDuplicateCertificate } from "./services/tax/correctCertificate";

import { ledgerCorrectionSchema, ledgerEntrySchema, happenedOnOf } from "./services/tax/ledgerEntryInput";

const patchSchema = z.object({
  status: z.enum(TAX_CERT_STATUSES).optional(),
  redeemedAt: z.string().optional(),
  // null clears it: the amount is not known.
  redeemedAmountCents: z.number().int().nonnegative().nullable().optional(),
  ownerOccupiedAtSale: z.boolean().optional(),
  scraTollingApplied: z.boolean().optional(),
  ownerName: z.string().max(240).nullable().optional(),
  ownerAddress: completeOwnerAddressSchema.nullable().optional(),
  notes: z.string().max(8_000).optional(),
});

/** The most certificates one page of the list carries. */
const LIST_PAGE_MAX = 500;
const listQuerySchema = z.object({
  q: z.string().trim().max(120).catch(""),
  page: z.coerce.number().int().min(1).catch(1),
  pageSize: z.coerce.number().int().min(1).max(LIST_PAGE_MAX).catch(LIST_PAGE_MAX),
});

/** Certificates whose parcel number, county or certificate number holds what was typed. */
function matchesSearch(q: string) {
  const has = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;
  // A parcel number is found with or without its dashes and spaces.
  const bare = /^[a-z0-9 ./-]+$/i.test(q) ? q.replace(/[^a-z0-9]/gi, "") : "";
  return or(
    ilike(taxCertificates.apn, has(q)),
    ilike(taxCertificates.county, has(removeCountySuffix(q).trim() || q)),
    ilike(taxCertificates.certificateNumber, has(q)),
    bare.length > 0 ? sql`regexp_replace(${taxCertificates.apn}, '[^A-Za-z0-9]', '', 'g') ILIKE ${has(bare)}` : undefined,
  );
}

/**
 * A created resource: 201 with its body. One writer for both create routes
 * (the single create and the bulk import), so a success status is set in one
 * place.
 */
function sendCreated(res: Response, body: unknown) {
  return res.status(201).json(body);
}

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
        const { q, page: asked, pageSize } = listQuerySchema.parse(req.query);
        const search = q ? matchesSearch(q) : undefined;
        if (search) conditions.push(search);

        // How many there are in all: until 2027-01-02 the list stopped at 500
        // and said nothing, with the latest deadlines missing.
        const [{ total = 0 } = {}] = await db
          .select({ total: sql<number>`COUNT(*)::int` })
          .from(taxCertificates)
          .where(and(...conditions));
        // A page past the end (the last certificate on it just left this list) is the last page.
        const page = Math.min(asked, Math.max(1, Math.ceil(Number(total) / pageSize)));

        const rows = await db
          .select()
          .from(taxCertificates)
          .where(and(...conditions))
          .orderBy(asc(taxCertificates.redemptionDeadline), asc(taxCertificates.id))
          .limit(pageSize)
          .offset((page - 1) * pageSize);

        // Decorate each row with a live redemption-amount snapshot so the
        // dashboard renders the running total without N+1 calls from the
        // client.
        const today = zoneTodayIso(req.organization?.timezone);
        const decorated = rows.map((row) => ({ ...row, ...certificateStanding(row, today) }));

        return res.json({
          certificates: decorated,
          total: Number(total),
          page,
          pageSize,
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

        const today = zoneTodayIso(req.organization?.timezone);
        const amt = certificateRedemptionAmount(row, today);

        const rule = STATE_REDEMPTION_RULES[row.state];
        return res.json({
          certificate: row,
          correcting: await correctionContext(orgId, row),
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
        const today = zoneTodayIso(req.organization?.timezone);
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

  // A later-tax payment recorded by mistake: a linked correcting entry takes it
  // off the total. The table is append-only, so nothing is edited or deleted,
  // and each payment can be corrected once.
  app.post(
    "/api/tax-certificates/:id/ledger/:entryId/correction",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const certificateId = routeParam(req.params.id);
        const entryId = z.string().uuid().safeParse(routeParam(req.params.entryId));
        if (!entryId.success) return Errors.notFound(res, "Tax payment");
        const parsed = ledgerCorrectionSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        const { correctSubsequentTax, buildCertificateLedger } = await import("./services/tax/certificateLedger");
        const outcome = await correctSubsequentTax(orgId, certificateId, entryId.data, parsed.data.source, req.user?.id ?? "unknown");
        if (outcome === "not_found") return Errors.notFound(res, "Tax payment");
        if (outcome === "already_corrected") return Errors.conflict(res, "That payment was already taken off this record. Nothing changed.");
        const { latestTaxEvents } = await import("./services/tax/taxEvents");
        const events = await latestTaxEvents(orgId, certificateId);
        res.json({ ledger: await buildCertificateLedger(orgId, certificateId, deadlineBasisOf(events.redemption_expiry?.ruleCited ?? null)) });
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
            // The county's own redemption figure. The notice states it in
            // place of AcreOS's. Supplied with its source or not at all — the
            // same operator-entered discipline as the deadline — and with the
            // date it is good for, when known.
            redemptionAmountCents: z.number().int().positive().optional(),
            redemptionAmountSource: z.string().trim().min(3).max(500).optional(),
            redemptionAmountAsOf: z.string().refine(isCalendarDate, "a calendar date (YYYY-MM-DD)").optional(),
          })
          .refine((d) => (d.redemptionAmountCents === undefined) === (d.redemptionAmountSource === undefined), {
            message: "a redemption amount you supply needs its source (e.g. the county's payoff quote), and a source needs the amount",
            path: ["redemptionAmountSource"],
          })
          .refine((d) => d.redemptionAmountAsOf === undefined || d.redemptionAmountCents !== undefined, {
            message: "a date for the county's figure needs the figure",
            path: ["redemptionAmountAsOf"],
          })
          .safeParse(req.body ?? {});
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        if (parsed.data.redemptionAmountAsOf && parsed.data.redemptionAmountAsOf > zoneTodayIso(req.organization?.timezone)) {
          return Errors.unprocessable(res, "The date of the county's figure is in the future. Enter the date the county gave it for, or leave the date blank.");
        }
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
            operatorAmountAsOf: parsed.data.redemptionAmountAsOf ?? null,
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
  // The rule (validation + the three-way redemption-deadline decision) and the
  // write live in services/tax/createTaxCertificate.ts, shared with the import.
  app.post(
    "/api/tax-certificates",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        // Parse at the boundary so no raw body reaches the service
        // (requestSchemasNeverCarryServerFields); the schema carries no
        // server-owned field — the org comes from the session, never the body.
        const parsed = createTaxCertificateSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        const outcome = prepareTaxCertificate(orgId, parsed.data);
        if (outcome.kind === "invalid") return Errors.validationFailed(res, outcome.error.flatten());
        if (outcome.kind === "refused") return Errors.badRequest(res, outcome.message, outcome.details);

        const values = outcome.certificate.values;
        const row = await writePreparedTaxCertificate(db, outcome.certificate, req.user?.id ?? "unknown").catch(async (err: unknown) => {
          if (!isDuplicateCertificate(err)) throw err;
          Errors.badRequest(res, await alreadyOnTheClock(orgId, values));
          return undefined;
        });
        if (row === undefined) return;
        if (!row) return Errors.internal(res, new Error("Insert returned no row"));
        // A certificate create IS the genuine cert.acquired event — fire the
        // acquired-kickoff workflow lane. Fire-and-forget; never blocks the 201.
        announceCertAcquired(row);
        return sendCreated(res, { certificate: row });
      } catch (err) {
        logger.error("taxCertificates.create failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Bulk import (CSV, mapped client-side) ─────────────────────────────────
  // Both take { rows: [...] } already mapped to the create fields. Every row
  // goes through prepareTaxCertificate — the single create's rule — and the
  // natural key is checked within the file and against the org's certificates.
  //   POST /api/tax-certificates/import/preview  judges every row; WRITES NOTHING.
  //   POST /api/tax-certificates/import          re-judges (the preview is never
  //        trusted); any bad row refuses the whole file — nothing is imported
  //        partially — else one transaction, then cert.acquired per row.
  const importRowsOf = (req: AuthenticatedRequest, res: Response): unknown[] | null => {
    const rows = (req.body as { rows?: unknown } | undefined)?.rows;
    if (!Array.isArray(rows)) {
      Errors.badRequest(res, "Send the certificates as { rows: [...] }, one object per certificate.");
      return null;
    }
    if (rows.length === 0) {
      Errors.badRequest(res, "The file has no certificate rows.");
      return null;
    }
    if (rows.length > TAX_CERT_IMPORT_MAX_ROWS) {
      Errors.badRequest(
        res,
        `One import can hold at most ${TAX_CERT_IMPORT_MAX_ROWS.toLocaleString("en-US")} certificates; this file has ${rows.length.toLocaleString("en-US")}. Split it and import each part.`,
        { maxRows: TAX_CERT_IMPORT_MAX_ROWS, rows: rows.length },
      );
      return null;
    }
    return rows;
  };

  app.post(
    "/api/tax-certificates/import/preview",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const rows = importRowsOf(req, res);
        if (!rows) return;
        const { validation } = await validateTaxCertificateImport(orgId, rows);
        return res.json(validation);
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/tax-certificates/import",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const rows = importRowsOf(req, res);
        if (!rows) return;
        const outcome = await importTaxCertificates(orgId, rows, req.user?.id ?? "unknown");
        if (outcome.status === "refused") {
          return Errors.badRequest(res, outcome.reason, outcome.validation);
        }
        logger.info("[tax-certificates] imported", { metadata: { organizationId: orgId, created: outcome.created } });
        return sendCreated(res, { created: outcome.created });
      } catch (err) {
        // Lost a race to the natural-key unique index after validation: the
        // transaction rolled back, so nothing was written.
        if (isDuplicateCertificate(err)) {
          return Errors.badRequest(res, "A certificate in this file was added to your clock while it was importing (same state, county, APN and sale date). Nothing was imported — preview the file again.");
        }
        logger.error("taxCertificates.import failed", err instanceof Error ? err : undefined);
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
        /** What was typed wrongly, put right: services/tax/correctCertificate.ts holds the rules. */
        const correct = async () => {
          const correction = certificateCorrectionSchema.safeParse(req.body);
          if (!correction.success) return Errors.validationFailed(res, correction.error.flatten());
          const r = await correctCertificate({ organizationId: orgId, certificateId: routeParam(req.params.id), input: correction.data, recordedBy: req.user?.id ?? "unknown", today: zoneTodayIso(req.organization?.timezone) });
          if (r.kind === "not_found") return Errors.notFound(res, "Certificate");
          if (r.kind === "refused") return Errors.unprocessable(res, r.reason);
          if (r.kind === "conflict") return Errors.conflict(res, r.reason);
          return res.json({ certificate: r.certificate, correction: r.correction });
        };
        if (certificateCorrectionBody.safeParse(req.body).success) return await correct();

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
          .select({ status: taxCertificates.status, redemptionDeadline: taxCertificates.redemptionDeadline, scraTollingApplied: taxCertificates.scraTollingApplied, redeemedAt: taxCertificates.redeemedAt })
          .from(taxCertificates)
          .where(and(eq(taxCertificates.id, routeParam(req.params.id)), eq(taxCertificates.organizationId, orgId)))
          .limit(1);
        if (!preImage) return Errors.notFound(res, "Certificate");
        const beforeStatus = preImage.status;
        // A cancelled certificate comes back to life in one place only.
        if (beforeStatus === "cancelled" && parsed.data.status === "active") return await correct();

        // A deed is not held while the owner can still redeem (V-Tax-1 T2b):
        // the clock reads deed_obtained / expired_to_deed as "deed held", and
        // the quiet-title and redeemable-deed gates read the clock, so this
        // status may not be asserted before the county's deadline has run.
        // SCRA hold first (TAX-01): a tolled certificate's date may already
        // have passed on paper, but in law it has not run — the hold reason,
        // not the date message, is the true one.
        const deadline = preImage.redemptionDeadline as unknown as string;
        const today = zoneTodayIso(req.organization?.timezone);
        if (parsed.data.status === "deed_obtained" || parsed.data.status === "expired_to_deed") {
          const scraHold = scraTollingHold(preImage.scraTollingApplied);
          if (scraHold) {
            return Errors.unprocessable(res, scraHold, { scraTolled: true });
          }
          if (deadline >= today) {
            return Errors.unprocessable(res, `Still redeemable until ${deadline}. The deed is not held until redemption has expired.`, { redeemableUntil: deadline });
          }
        }

        // The redeemed amount is what the county PAID, so only the customer can
        // say it. Until 2026-12-21 a blank amount was filled with AcreOS's own
        // computed payoff, which then read as money received. Now it stays
        // unknown and every reader says "amount not recorded"; the computed
        // figure for that day is GET .../redemption-amount?asOf=.
        if (parsed.data.status === "redeemed" && !parsed.data.redeemedAt && !preImage.redeemedAt) {
          update.redeemedAt = today;
        }

        const row = await db.transaction(async (tx) => {
          const [updated] = await tx
            .update(taxCertificates)
            .set(update)
            .where(and(eq(taxCertificates.id, routeParam(req.params.id)), eq(taxCertificates.organizationId, orgId)))
            .returning();
          // Nothing is left to redeem: its open alerts ("file foreclosure",
          // "closes in N days") end with the status that ended the window.
          if (updated && updated.status !== "active") await resolveRedemptionAlerts(tx, orgId, updated.id, null);
          return updated;
        });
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
        const asOf = (req.query.asOf as string | undefined) ?? zoneTodayIso(req.organization?.timezone);
        const [row] = await db
          .select()
          .from(taxCertificates)
          .where(and(eq(taxCertificates.id, routeParam(req.params.id)), eq(taxCertificates.organizationId, orgId)))
          .limit(1);
        if (!row) return Errors.notFound(res, "Certificate");

        return res.json(redemptionAmountAsOf(row, asOf));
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
        const today = zoneTodayIso(req.organization?.timezone);
        const in30 = addDaysIso(today, 30);
        const in90 = addDaysIso(today, 90);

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
