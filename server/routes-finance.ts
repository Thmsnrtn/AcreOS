import type { Express, Response } from "express";
// Book-wide figures read the WHOLE book, not the 5000-row capped lists
// (DEFECT-0170): old notes are the ones most likely to be late.
import { agingReport, lateNotes, mostLateNote, openNotes, portfolioDelinquency } from "@shared/notes/noteBookReports";
import { dashboardNoteFigures, type DashboardNoteFiguresResponse } from "@shared/notes/dashboardNoteFigures";
import { readAssignmentFees } from "./storage/assignmentFees";
import { readAllNotes, readAllPayments, readAllProperties, readNotePayments } from "./storage/wholeBookReads";
import { storage, db, calculateMonthlyPayment } from "./storage";
import { z } from "zod";
import { insertNoteSchema, payments as paymentsTable, paymentReminders, notes as notesTable, deals as dealsTable, properties as propertiesTable } from "@shared/schema";
import { paymentCounts } from "@shared/notes/countedPayment";
import { eq, and, sql, count, inArray } from "drizzle-orm";
import { acquiredNotes as acquiredNotesTable, notePayments as acquiredNotePaymentsTable, SELLER_FINANCE_BOOK_ID } from "@shared/schema/notes-vertical";
import { summarizeAcquiredBook, acquiredDelinquency } from "./services/finance/acquiredBook";
import { financeBookFigures, type FinanceBookFiguresResponse } from "@shared/notes/personaFinanceMetrics";
import { achDebitAttempts } from "@shared/schema/ach-autopay";
import { realDeal, realNote, realProperty, withSampleFlag } from "./services/onboarding/sampleFilters";
import { isAuthenticated } from "./auth";
import { Errors, sendError, sendErrorWithFields } from "./utils/errors";
// A declared permission that nothing enforces is not a permission.
import { requirePermission } from "./utils/permissions";
import { requireRole } from "./middleware/roleGuard";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { checkUsageLimit } from "./services/usageLimits";
import { usageLimitGate, refusePlanLimit } from "./middleware/usageLimitGate";
import { usageMeteringService, creditService } from "./services/credits";
import { financeAgentService } from "./services/financeAgent";
import { originateBodySchema } from "./services/notes/originateBody";
import { deriveServicedDelinquency } from "./services/notes/servicedDelinquency";
import { lenderCalendarDay } from "./services/notes/lenderCalendarDay";
import { reminderOutcome, REMINDER_STATUS } from "./services/reminderOutcome";
import { exportNotesToCSV, type ExportFilters } from "./services/importExport";
import { checkUsury } from "./services/usury";
import { logger } from "./utils/logger";
import { ATR_CURE_REFUSAL_MESSAGE, AtrDeterminationRequired, calculateAmortizationSchedule } from "./storage/noteRepo";
import { scheduledDueDate } from "./services/notes/scheduleAnchor";
import { markInstallmentsPaid } from "./services/notes/installmentAdvance";
import { decimalDollarsToCents } from "./services/notePaymentMath";
import { receivedAtFor } from "./services/notes/paymentReceivedDate";
import { noteAroundPayment } from "./services/notes/noteAroundPayment";
import { HAND_REVERSAL_REASONS, handPaymentTransactionId } from "@shared/notes/handRecordedPayment";
import { DISPUTE_LOST_REASON } from "@shared/notes/lostDispute";
import { isCalendarDate, parseCalendarDate } from "@shared/dates/calendar";
import { monthsUpTo, recordedDay } from "@shared/dates/periods";
import { zoneToday } from "./utils/orgToday";
import {
  persistAtrDetermination,
  attestorUserIdToInt,
  AtrIncompleteError,
  type AtrDeterminationInput,
} from "./services/atrSafeHarbor";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { originatedNoteId } from "./utils/originatedNoteId";
import { ActivationRefused } from "./services/notes/originationGate";
import { liveNote } from "./storage/liveNotes";
import { borrowerChangeRefusal, cancelNoticesToFormerBorrower, isLiveLead } from "./services/notes/borrowerChange";
import { NOTE_FORM_MESSAGES } from "@shared/forms/note";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { linkedVisibleTo, mayOpenRecord } from "./services/recordsForViewer";
import { visiblePage } from "./services/noticeLeadScope";

/**
 * The one mapping of an activation refusal to its response, shared by the
 * note create, update and originate paths: 422 in the { error, message,
 * details, statusCode } shape.
 *  - ActivationRefused (the Leg 3 gate, incl. the legacy-code refusal) →
 *    error = its code (ATR_DETERMINATION_REQUIRED when an ATR basis is
 *    missing, else ACTIVATION_REFUSED), details.refusals = every failed check
 *    with its element, message and curing fact.
 *  - AtrDeterminationRequired (a cure / reactivation without an ATR basis,
 *    still thrown by noteRepo.updateNote) → ATR_DETERMINATION_REQUIRED with
 *    an empty refusal list.
 * Returns false (and sends nothing) for any other error.
 */
function sendActivationRefusal(res: Response, e: unknown, extra?: Record<string, unknown>): boolean {
  const base = {
    regulatoryCite: "12 CFR §1026.43(c)",
    acceptedExemptionCodes: ["raw_land", "business_purpose", "commercial_borrower"],
    useEndpoint: "POST /api/notes/:id/originate",
    ...extra,
  };
  if (e instanceof ActivationRefused) {
    sendError(res, 422, e.code, e.message, {
      ...base,
      refusals: e.refusals.map((r) => ({
        check: r.check,
        element: r.element ?? null,
        message: r.message,
        curingFact: r.curingFact,
      })),
    });
    return true;
  }
  if (e instanceof AtrDeterminationRequired) {
    sendError(res, 422, e.code, ATR_CURE_REFUSAL_MESSAGE, { ...base, refusals: [] });
    return true;
  }
  return false;
}

// Zod schema for note updates — only user-editable fields are allowed.
// Sensitive fields (organizationId, currentBalance, interestRate, accessToken,
// amortizationSchedule, id, createdAt, updatedAt, deletedAt, deletedBy,
// pendingCheckoutSessionId, paymentLinkId, daysDelinquent, delinquencyStatus, reminderCount,
// lastReminderSentAt, taxEscrowBalance) are excluded to prevent field injection.
const updateNoteSchema = z.object({
  propertyId: z.number().nullable().optional(),
  borrowerId: z.number().int().positive().nullable().optional(),
  // The lender's answer when the note already has records on it and nobody is
  // on it (BORROWER_RECORDS_UNCONFIRMED). Never stored on the note.
  recordsAreTheirs: z.literal(true).optional(),

  // Note terms — originalPrincipal and termMonths can be corrected, but
  // interestRate is excluded (checked separately via usury logic) and
  // currentBalance is system-calculated from payments.
  originalPrincipal: z.string().optional(),
  termMonths: z.number().optional(),
  monthlyPayment: z.string().optional(),

  // Additional fees
  serviceFee: z.string().optional(),
  lateFee: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, NOTE_FORM_MESSAGES.lateFee).optional(),
  // null = the note states no grace period, so no late fee is charged on it.
  gracePeriodDays: z.number().int(NOTE_FORM_MESSAGES.gracePeriodDays).min(0, NOTE_FORM_MESSAGES.gracePeriodDays).max(365, NOTE_FORM_MESSAGES.gracePeriodDays).nullable().optional(),

  // Property Tax Escrow — enable/disable and tax amount config
  taxEscrowEnabled: z.boolean().optional(),
  annualPropertyTax: z.string().optional(),
  monthlyTaxEscrow: z.string().optional(),
  taxEscrowAccountId: z.string().nullable().optional(),
  lastTaxPaymentDate: z.coerce.date().nullable().optional(),
  nextTaxDueDate: z.coerce.date().nullable().optional(),
  taxPaymentYear: z.number().nullable().optional(),
  countyTaxPortalUrl: z.string().nullable().optional(),

  // Dates
  startDate: z.coerce.date().optional(),
  firstPaymentDate: z.coerce.date().optional(),
  nextPaymentDate: z.coerce.date().nullable().optional(),
  maturityDate: z.coerce.date().nullable().optional(),

  // Status (only valid transitions)
  status: z.enum(["pending", "active", "paid_off", "defaulted", "foreclosed"]).optional(),

  // Down payment
  downPayment: z.string().optional(),
  downPaymentReceived: z.boolean().optional(),

  // Payment method (user-facing configuration)
  paymentMethod: z.string().nullable().optional(),
  paymentAccountId: z.string().nullable().optional(),
  autoPayEnabled: z.boolean().optional(),
  fallbackPaymentAccounts: z.array(z.object({
    profileId: z.string(),
    method: z.enum(["ach_actum", "ach_authorize", "card_stripe", "card_authorize"]),
    last4: z.string().optional(),
    bankName: z.string().optional(),
    order: z.number(),
    isActive: z.boolean(),
  })).nullable().optional(),

  // Entity ownership
  owningEntity: z.string().nullable().optional(),

  // Free-text notes
  notes: z.string().nullable().optional(),
}).strict();

/**
 * How much of the org's book is the "Try with sample data" fixture — so a
 * surface that leaves it out can say so ("3 sample notes not included")
 * instead of showing a demo's figures as earned, or zeros with no reason.
 */
async function countSampleBook(orgId: number): Promise<{ notes: number; deals: number; properties: number }> {
  const [[n], [d], [p]] = await Promise.all([
    db.select({ c: count() }).from(notesTable).where(and(eq(notesTable.organizationId, orgId), sql`NOT (${realNote()})`, liveNote())),
    db.select({ c: count() }).from(dealsTable).where(and(eq(dealsTable.organizationId, orgId), sql`NOT (${realDeal()})`)),
    db.select({ c: count() }).from(propertiesTable).where(and(eq(propertiesTable.organizationId, orgId), sql`NOT (${realProperty()})`)),
  ]);
  return { notes: Number(n?.c ?? 0), deals: Number(d?.c ?? 0), properties: Number(p?.c ?? 0) };
}

/**
 * The honest response for a manual reminder: what the dispatch actually did.
 * `sent` is true only when a rail accepted the notice; `queued` when it is
 * still in the dispatcher's hands and will go out on the next sweep (the
 * request succeeded, nothing has been sent yet); every other status is
 * reported as not sent, with the reason the finance agent recorded.
 */
export function reminderOutcomeBody(
  action: string,
  result: { reminderId?: number; status?: string; deliveryNote?: string },
) {
  const status = result.status ?? "unknown";
  const outcome = reminderOutcome(result);
  const sent = outcome === "delivered";
  const queued = outcome === "queued";
  const verb = action === "escalate" ? "Escalation notice" : "Reminder";
  const message = sent
    ? `${verb} sent.`
    : queued
      ? `${verb} queued for sending — it has not gone out yet${result.deliveryNote ? `: ${result.deliveryNote}` : "."}`
      : status === REMINDER_STATUS.documentReady
        ? `${verb} letter prepared — it has not been mailed.`
        : `${verb} not sent${result.deliveryNote ? `: ${result.deliveryNote}` : ` (status: ${status}).`}`;
  return {
    success: sent || queued,
    sent,
    queued,
    action,
    reminderId: result.reminderId,
    status,
    deliveryNote: result.deliveryNote ?? null,
    message,
  };
}

export function registerFinanceRoutes(app: Express): void {
  const api = app;

  // NOTES (Seller Financing)
  // ============================================
  
  api.get("/api/notes", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    // The notes LIST stays the capped, newest-first UI read (DEFECT-0170
    // audit): the whole book, oldest first, with every amortization
    // schedule, is the wrong payload for a table. Book-wide figures come
    // from the finance summary endpoints, which read the whole book.
    //
    // Each row carries `isSample` (founder ruling 2026-12-20, item 6): the
    // "Try with sample data" notes stay in this list, labelled, while the
    // tiles above it count the real book only.
    try {
      const notes = await storage.getNotes(org.id);
      res.json(await withSampleFlag(org.id, notes));
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // STR-021: stateless amortization preview. Registered BEFORE /:id so
  // Express resolves the verb-style path to this handler.
  api.get("/api/notes/amortize", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const principal = Number(req.query.principal);
      const rate = Number(req.query.rate);
      const termMonths = Number(req.query.termMonths);
      if (!Number.isFinite(principal) || principal <= 0) {
        return Errors.badRequest(res, "principal must be a positive number");
      }
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        return Errors.badRequest(res, "rate must be between 0 and 100 (annual percent)");
      }
      if (!Number.isFinite(termMonths) || termMonths <= 0 || termMonths > 600) {
        return Errors.badRequest(res, "termMonths must be between 1 and 600");
      }
      const r = rate / 100 / 12;
      const monthlyPayment = r === 0
        ? principal / termMonths
        : (principal * r) / (1 - Math.pow(1 + r, -termMonths));
      const totalPaid = monthlyPayment * termMonths;
      const totalInterest = totalPaid - principal;
      res.json({
        principal,
        annualRate: rate,
        termMonths,
        monthlyPayment: Number(monthlyPayment.toFixed(2)),
        totalPaid: Number(totalPaid.toFixed(2)),
        totalInterest: Number(totalInterest.toFixed(2)),
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // The Finance page's tiles and note-persona heroes over EVERY live note
  // (DEFECT-0171): the same population as the /api/notes list, without its
  // 5,000-row cap. The page summed that list in the browser, so past 5,000
  // notes every tile was short, the oldest notes dropped first. Registered
  // BEFORE /api/notes/:id so the literal path wins.
  // Real book only (founder ruling 2026-12-20, item 6): the "Try with sample
  // data" notes stay in the notes list and are counted out of these figures,
  // with the number left out reported alongside so the tiles can say so.
  api.get("/api/notes/finance-figures", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const [book, sample] = await Promise.all([
        readAllNotes(org.id, { realOnly: true }),
        countSampleBook(org.id),
      ]);
      const body: FinanceBookFiguresResponse = {
        ...financeBookFigures(book, await lenderCalendarDay(org.id)),
        sampleNotesExcluded: sample.notes,
      };
      res.json(body);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // export — registered BEFORE /api/notes/:id so the literal path wins (2026-07-11 route-order sweep).
  api.get("/api/notes/export", isAuthenticated, getOrCreateOrg, requirePermission("canExportData"), async (req, res) => {
    const org = req.organization;
    const csv = await exportNotesToCSV(org.id);
    const date = clock.now().toISOString().split("T")[0];
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="notes-${date}.csv"`);
    res.send(csv);
  });

  // The Today note widgets' figures over EVERY live note (DEFECT-0171). The
  // widgets summed the capped /api/notes list in the browser, so past 5,000
  // notes each figure was short, oldest notes dropped first. Registered
  // BEFORE /api/notes/:id so the literal path wins.
  // The same real book Finance's tiles read (founder ruling 2026-12-20, items
  // 5 and 6): were Today to count sample notes Finance leaves out, the two
  // doors would again give two late counts for one book.
  api.get("/api/notes/book-summary", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const [book, sample] = await Promise.all([
        readAllNotes(org.id, { realOnly: true }),
        countSampleBook(org.id),
      ]);
      const asOf = await lenderCalendarDay(org.id);
      const body: DashboardNoteFiguresResponse = {
        ...dashboardNoteFigures(book, asOf),
        sampleNotesExcluded: sample.notes,
        mostLate: mostLateNote(book, asOf),
      };
      res.json(body);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // delinquent — registered BEFORE /api/notes/:id so the literal path wins (2026-07-11 route-order sweep).
  api.get("/api/notes/delinquent", isAuthenticated, getOrCreateOrg, async (req, res) => {
    // Founder ruling 2026-12-20, item 5: exactly the notes `classifyNote`
    // calls late — stored "delinquent" included, a note due TODAY excluded —
    // oldest due date first. This used to return storage.getDelinquentNotes,
    // which is the dunning ladder's work-set (stored "active" AND due <= now,
    // due-today included so the ladder's "due" rung fires on the day), not the
    // delinquency rule; the ladder keeps reading it.
    try {
      const org = req.organization;
      const late = lateNotes(await readAllNotes(org.id), await lenderCalendarDay(org.id));
      res.json(await withSampleFlag(org.id, late));
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.get("/api/notes/:id", isAuthenticated, getOrCreateOrg, async (req, res, next) => {
    const org = req.organization;
    const id = Number(routeParam(req.params.id));
    if (!Number.isFinite(id) || id <= 0) {
      // Not a numeric note id — fall through so LATER literal routes under
      // /api/notes/* (e.g. insurance-watch, registered by routes-notes.ts
      // AFTER this file in routes.ts) can match. Returning 404 here
      // swallowed them cross-file (2026-07-11 sweep).
      return next();
    }
    const note = await storage.getNote(org.id, id);
    if (!note) return Errors.notFound(res, "Note");
    res.json(note);
  });

  api.post("/api/notes", isAuthenticated, getOrCreateOrg, usageLimitGate("notes"), async (req, res) => {
    try {
      const org = req.organization;
      
      const usageCheck = await checkUsageLimit(org.id, "notes");
      if (!usageCheck.allowed) {
        return refusePlanLimit(res, usageCheck);
      }
      
      // Usury hard block: check interest rate against state law before saving
      if (req.body.interestRate && req.body.propertyId) {
        const property = await storage.getProperty(org.id, Number(req.body.propertyId));
        if (property?.state) {
          const usury = checkUsury(property.state, Number(req.body.interestRate));
          if (usury.warningLevel === 'violation') {
            return sendErrorWithFields(res, 422, "USURY_VIOLATION", `Interest rate ${req.body.interestRate}% exceeds ${property.state} usury limit of ${usury.maxAllowedRate}%. This transaction cannot be saved.`, {
              code: 'USURY_VIOLATION',
              limit: usury.maxAllowedRate,
              rate: req.body.interestRate,
              state: property.state,
            });
          }
        }
      }

      // STR-020: never trust a client-supplied monthlyPayment. Always
      // compute from (principal, rate, term). Reject if any of those are
      // missing instead of silently persisting a garbage payment the
      // amortization schedule generator will choke on later.
      if (!req.body.originalPrincipal || !req.body.interestRate || !req.body.termMonths) {
        return Errors.badRequest(res, "originalPrincipal, interestRate, and termMonths are required to create a note");
      }
      const monthlyPayment = calculateMonthlyPayment(
        Number(req.body.originalPrincipal),
        Number(req.body.interestRate),
        Number(req.body.termMonths)
      );

      // Convert date strings to Date objects
      const startDate = req.body.startDate ? new Date(req.body.startDate) : clock.now();
      const firstPaymentDate = req.body.firstPaymentDate ? new Date(req.body.firstPaymentDate) : clock.now();
      const maturityDate = req.body.maturityDate ? new Date(req.body.maturityDate) : undefined;
      const nextPaymentDate = req.body.nextPaymentDate ? new Date(req.body.nextPaymentDate) : firstPaymentDate;

      // Reg-Z §1026.43 + Notes V2 Leg 3 activation gate.
      //
      // The ATR determination is never taken from a create body. Only
      // persistAtrDetermination (POST /api/notes/:id/originate, attestor =
      // the session) may write atrDetermination / atrDeterminationCompleted /
      // atrDeterminationCompletedAt (founder decision 2026-11-05 §3.2: the
      // bare flag is closed on every path). They are dropped here, so a
      // create body cannot assert a determination, bare or with a payload.
      const {
        atrDetermination: _droppedAtrDetermination,
        atrDeterminationCompleted: _droppedAtrFlag,
        atrDeterminationCompletedAt: _droppedAtrAt,
        ...createBody
      } = req.body ?? {};
      // The status:
      //  - 'active' WITH an ATR basis claimed (an exemption code, or the
      //    dropped determination fields) goes to storage.createNote as
      //    'active'; the gate there decides, and a refusal is a 422 naming
      //    every failed check. A dropped bare flag with no exemption refuses
      //    (atr_missing) — it never activates and never silently downgrades.
      //  - 'active' with NO basis claimed at all, or no status, lands
      //    'pending' — the Finance form sends status 'active' by default
      //    with no ATR fields, and its notes are originated through
      //    POST /api/notes/:id/originate. Nothing activates on this branch.
      //  - Any other status lands 'pending', as before: a create never lands
      //    a consummated-looking status (paid_off, defaulted …) past the gate.
      const claimsAtrBasis =
        req.body?.atrExemptionCode !== undefined ||
        req.body?.atrDeterminationCompleted !== undefined ||
        req.body?.atrDetermination !== undefined;
      const resolvedStatus = req.body?.status === "active" && claimsAtrBasis ? "active" : "pending";

      const input = insertNoteSchema.parse({
        ...createBody,
        organizationId: org.id,
        monthlyPayment: String(monthlyPayment),
        currentBalance: req.body.originalPrincipal,
        startDate,
        firstPaymentDate,
        maturityDate,
        nextPaymentDate,
        status: resolvedStatus,
      });
      let note;
      try {
        note = await storage.createNote(input, { recordedBy: getUserId(req as AuthenticatedRequest) });
      } catch (e: unknown) {
        if (sendActivationRefusal(res, e)) return;
        throw e;
      }

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "create",
        entityType: "note",
        entityId: note.id,
        changes: { after: input, fields: Object.keys(input) },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });

      res.status(201).json(note);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  api.put("/api/notes/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const noteId = Number(routeParam(req.params.id));
    if (isNaN(noteId)) {
      return Errors.badRequest(res, "Invalid note ID");
    }
    const existingNote = await storage.getNote(org.id, noteId);
    // A member limited to their assigned leads may not edit a note that hangs
    // off someone else's: to them it is not there.
    const viewer = await leadViewerForRequest(req as AuthenticatedRequest);
    if (!existingNote || !(await mayOpenRecord(org.id, viewer, { noteId }))) return Errors.notFound(res, "Note");

    // Validate and whitelist fields — rejects any unexpected / sensitive keys
    let validated: Omit<z.infer<typeof updateNoteSchema>, "recordsAreTheirs">;
    let recordsAreTheirs: true | undefined;
    try {
      ({ recordsAreTheirs, ...validated } = updateNoteSchema.parse(req.body));
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.validationFailed(res, err.issues);
      }
      throw err;
    }

    // Leaving borrowerId out changes nothing; sending the same one is not a change.
    const newBorrowerId = validated.borrowerId;
    const borrowerChanges = newBorrowerId !== undefined && newBorrowerId !== existingNote.borrowerId;
    if (borrowerChanges) {
      if (newBorrowerId !== null && !((await isLiveLead(org.id, newBorrowerId)) && (await mayOpenRecord(org.id, viewer, { leadId: newBorrowerId })))) {
        return Errors.notFound(res, "Lead");
      }
      const refusal = await borrowerChangeRefusal(existingNote, newBorrowerId, recordsAreTheirs);
      if (refusal) return Errors.conflict(res, refusal.message, { code: refusal.code });
    }

    // Usury hard block: check updated interest rate against state law before saving
    const rateToCheck = existingNote.interestRate;
    const propertyId = validated.propertyId ?? existingNote.propertyId;
    if (rateToCheck && propertyId) {
      const property = await storage.getProperty(org.id, Number(propertyId));
      if (property?.state) {
        const usury = checkUsury(property.state, Number(rateToCheck));
        if (usury.warningLevel === 'violation') {
          return sendErrorWithFields(res, 422, "USURY_VIOLATION", `Interest rate ${rateToCheck}% exceeds ${property.state} usury limit of ${usury.maxAllowedRate}%. This transaction cannot be saved.`, {
            code: 'USURY_VIOLATION',
            limit: usury.maxAllowedRate,
            rate: rateToCheck,
            state: property.state,
          });
        }
      }
    }

    let note;
    try {
      note = await storage.updateNote(noteId, validated, org.id, { recordedBy: getUserId(req as AuthenticatedRequest) });
    } catch (e: unknown) {
      if (sendActivationRefusal(res, e)) return;
      throw e;
    }
    if (borrowerChanges) await cancelNoticesToFormerBorrower(existingNote);

    const user = req.user;
    const userId = user?.id || user?.id;
    await storage.createAuditLogEntry({
      organizationId: org.id,
      userId,
      action: "update",
      entityType: "note",
      entityId: noteId,
      changes: { before: existingNote, after: note, fields: Object.keys(validated), ...(borrowerChanges && recordsAreTheirs && { recordsAreTheirs }) },
      ipAddress: req.ip || req.socket?.remoteAddress,
      userAgent: req.headers["user-agent"],
    });
    // A payment link already sent asks for the old payment, or for a note that takes none now.
    if (existingNote.paymentLinkId) {
      const { servicedNoteTakesPayment, turnOffPaymentLink } = await import("./services/borrower/portalPaymentPosting");
      if (!servicedNoteTakesPayment(note.status) || Number(note.monthlyPayment) !== Number(existingNote.monthlyPayment)) {
        turnOffPaymentLink(existingNote, existingNote.paymentLinkId);
      }
    }

    res.json(note);
  });

  // ── POST /api/notes/:id/originate ─────────────────────────────────────────
  //
  // The Reg-Z §1026.43 consummation chokepoint. Accepts either:
  //   { atrDetermination: <eight-factor payload> } — runs
  //     persistAtrDetermination() (which validates + writes the attestation
  //     row + sets atrDeterminationCompleted=true), then flips status to
  //     'active'.
  //   { atrExemptionCode: "raw_land" | "business_purpose" | "commercial_borrower" }
  //     — the loan is statutorily out of scope; record the code and flip
  //     status to 'active'.
  //
  // The DB CHECK constraint notes_atr_origination_gate is the second line
  // of defense: if any code path forgets to call this route and tries to
  // flip status='active' raw, Postgres rejects it.
  api.post(
    "/api/notes/:id/originate",
    isAuthenticated,
    getOrCreateOrg,
    async (req, res) => {
      const authedReq = req as AuthenticatedRequest;
      try {
        const orgId = getOrganizationId(authedReq);
        const userId = getUserId(authedReq);
        const noteId = Number(routeParam(req.params.id));
        if (!Number.isFinite(noteId) || noteId <= 0) {
          return Errors.badRequest(res, "Invalid note ID");
        }

        const existing = await storage.getNote(orgId, noteId);
        if (!existing) return Errors.notFound(res, "Note");
        if (existing.status === "active") {
          return sendError(res, 409, "ALREADY_ACTIVE", "Note has already been originated; status is 'active'.");
        }

        const parsed = originateBodySchema.safeParse(req.body);
        if (!parsed.success) {
          return Errors.validationFailed(res, parsed.error.issues);
        }

        if (parsed.data.atrDetermination) {
          try {
            // THE ATTESTOR IS THE SESSION, NEVER THE REQUEST BODY.
            //
            // This used to spread the client payload and override only `noteId`
            // and `organizationId`, so `attestedBy` / `attestedByUserId` arrived
            // from the browser: any caller with a valid session could name a
            // colleague, a departed employee or an invented person as the
            // certifier of a §1026.43 credit determination — a record built to
            // be read by an examiner or a court years later. The authenticated
            // user was already in hand two dozen lines up (`getUserId`), used
            // for the audit-log entry and not for the attestation itself.
            //
            // No UX cost and no new approval click: the operator still ticks the
            // same box. AcreOS simply stops taking their word for who they are.
            const sessionUser = authedReq.user;
            const attestorName =
              [sessionUser.firstName, sessionUser.lastName].filter(Boolean).join(" ").trim() ||
              sessionUser.email ||
              userId;
            const atrInput: AtrDeterminationInput = {
              ...parsed.data.atrDetermination,
              noteId,
              organizationId: orgId,
              attestedBy: `${attestorName} (user:${userId})`,
              attestedByUserId: attestorUserIdToInt(userId),
            };
            await persistAtrDetermination(atrInput);
          } catch (atrErr) {
            if (atrErr instanceof AtrIncompleteError) {
              return sendErrorWithFields(res, 422, "ATR_INCOMPLETE", atrErr.message, {
                details: { code: atrErr.code, missing: atrErr.missing },
              });
            }
            throw atrErr;
          }
        }

        // Flip status to active. updateNote runs the activation gate (in
        // addition to the DB CHECK constraint) inside ONE transaction that
        // also holds the row lock, the activation_gate_passed record and the
        // UPDATE.
        //
        // Exemption branch: the code is written by that SAME updateNote call
        // (org-scoped WHERE, same transaction), so the code and the
        // activation commit or roll back together — a refused activation
        // leaves no code behind. (This replaces a separate, id-only
        // db.update of the code that ran before, outside any transaction.)
        //
        // ATR branch: persistAtrDetermination above commits its own
        // transaction (the column write + its atr_determination_written audit
        // row) before this one opens; neither it nor updateNote accepts an
        // outer transaction. A gate refusal here therefore leaves the
        // determination recorded and the note pending — a determination with
        // no activation, never an activation with no determination.
        let activated;
        try {
          activated = await storage.updateNote(
            noteId,
            parsed.data.atrExemptionCode
              ? { status: "active", atrExemptionCode: parsed.data.atrExemptionCode }
              : { status: "active" },
            orgId,
            { recordedBy: userId },
          );
        } catch (e: unknown) {
          if (sendActivationRefusal(res, e, { atrDeterminationRecorded: !!parsed.data.atrDetermination })) return;
          throw e;
        }

        await storage.createAuditLogEntry({
          organizationId: orgId,
          userId,
          action: "originate",
          entityType: "note",
          entityId: noteId,
          changes: {
            before: { status: existing.status },
            after: { status: "active" },
            fields: ["status"],
          },
          ipAddress: req.ip || req.socket?.remoteAddress || null,
          userAgent: (req.headers["user-agent"] as string) || null,
          metadata: {
            regulatoryCite: "12 CFR §1026.43(c)",
            mode: parsed.data.atrDetermination ? "atr_determination" : "exemption",
            exemptionCode: parsed.data.atrExemptionCode ?? null,
          },
        });

        logger.info("notes.originated", {
          noteId,
          organizationId: orgId,
          mode: parsed.data.atrDetermination ? "atr_determination" : "exemption",
          exemptionCode: parsed.data.atrExemptionCode ?? null,
        });

        res.json(activated);
      } catch (error) {
        logger.error("notes.originate.failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        Errors.internal(res, error);
      }
    },
  );

  api.delete("/api/notes/:id", isAuthenticated, getOrCreateOrg, requirePermission("canDeleteNotes"), async (req, res) => {
    const org = req.organization;
    const noteId = Number(routeParam(req.params.id));
    if (isNaN(noteId)) {
      return Errors.badRequest(res, "Invalid note ID");
    }
    const existingNote = await storage.getNote(org.id, noteId);
    if (!existingNote) {
      return Errors.notFound(res, "Note");
    }

    const user = req.user;
    const userId = user?.id;
    // Soft delete: payment ledger rows on this note survive (ruling 2026-12-15).
    const deleted = await storage.deleteNote(noteId, org.id, userId ?? null);
    if (!deleted) {
      return Errors.notFound(res, "Note");
    }
    if (existingNote.paymentLinkId) {
      const { turnOffPaymentLink } = await import("./services/borrower/portalPaymentPosting");
      turnOffPaymentLink(existingNote, existingNote.paymentLinkId);
    }

    await storage.createAuditLogEntry({
      organizationId: org.id,
      userId,
      action: "delete",
      entityType: "note",
      entityId: noteId,
      changes: { before: existingNote, fields: ["deleted"] },
      ipAddress: req.ip || req.socket?.remoteAddress,
      userAgent: req.headers["user-agent"],
    });

    res.status(204).send();
  });
  
  
  // Calculate payment helper endpoint
  api.post("/api/notes/calculate-payment", isAuthenticated, async (req, res) => {
    const { principal, interestRate, termMonths } = req.body;
    const payment = calculateMonthlyPayment(
      Number(principal),
      Number(interestRate),
      Number(termMonths)
    );
    res.json({ monthlyPayment: payment });
  });

  // ============================================
  // FINANCE AGENT - DELINQUENCY & REMINDERS
  // ============================================
  

  api.get("/api/notes/:id/reminders", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const noteId = Number(routeParam(req.params.id));
    const note = await storage.getNote(org.id, noteId);
    if (!note || !(await mayOpenRecord(org.id, await leadViewerForRequest(req), { noteId }))) return Errors.notFound(res, "Note");

    const reminders = await storage.getRemindersForNote(org.id, noteId);
    res.json(reminders);
  });

  api.post("/api/notes/:id/send-reminder", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const noteId = Number(routeParam(req.params.id));
      const { type = "due" } = req.body;
      
      const validTypes = ["upcoming", "due", "late", "final_warning"];
      if (!validTypes.includes(type)) {
        return Errors.badRequest(res, "Invalid reminder type");
      }
      
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { noteId }))) return Errors.notFound(res, "Note");
      
      const result = await financeAgentService.sendManualReminder(noteId, org.id, type);
      
      if (!result.success) {
        return Errors.badRequest(res, result.error);
      }

      res.json(reminderOutcomeBody("send_reminder", result));
    } catch (err) {
      logger.error("Error sending manual reminder", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  // ============================================
  // PHASE 6.1: AMORTIZATION SCHEDULE ROUTES
  // ============================================

  api.get("/api/notes/:id/schedule", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const noteId = Number(routeParam(req.params.id));
      const note = await storage.getNote(org.id, noteId);
      if (!note) return Errors.notFound(res, "Note");

      const schedule = note.amortizationSchedule || [];
      const totalInterest = schedule.reduce((sum, s) => sum + (s.interest || 0), 0);
      const payoffDate = schedule.length > 0 ? schedule[schedule.length - 1].dueDate : null;
      
      res.json({
        noteId: note.id,
        schedule,
        summary: {
          totalPayments: schedule.length,
          paidPayments: schedule.filter(s => s.status === 'paid').length,
          totalInterest: Number(totalInterest.toFixed(2)),
          payoffDate,
          originalPrincipal: Number(note.originalPrincipal),
          monthlyPayment: Number(note.monthlyPayment),
          interestRate: Number(note.interestRate),
        }
      });
    } catch (err) {
      logger.error("Error getting schedule", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.post("/api/notes/:id/schedule/generate", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const noteId = Number(routeParam(req.params.id));
      const note = await storage.getNote(org.id, noteId);
      if (!note) return Errors.notFound(res, "Note");

      const principal = Number(note.originalPrincipal);
      const annualRate = Number(note.interestRate);
      const termMonths = note.termMonths;
      const monthlyPayment = Number(note.monthlyPayment);
      const startDate = note.startDate ? new Date(note.startDate) : clock.now();

      // The same builder createNote uses, so a regenerated schedule keeps the
      // note's first payment date as its anchor (LWALK-OBS-1).
      const firstPaymentDate = note.firstPaymentDate ? new Date(note.firstPaymentDate) : null;
      // The rows are rebuilt; the installments already paid stay paid. Every
      // row used to come back "pending", so one press erased the payment count
      // for the lender and the borrower, and nothing restored it.
      const alreadyPaid = (note.amortizationSchedule ?? []).filter((s) => s.status === "paid").length;
      const schedule = markInstallmentsPaid(
        calculateAmortizationSchedule(
          principal,
          annualRate,
          termMonths,
          monthlyPayment,
          startDate,
          firstPaymentDate,
        ),
        alreadyPaid,
      );
      // Maturity follows the regenerated schedule: the last payment's due
      // date, on the same anchor (LWALK-OBS-1). A note created before the
      // anchor fix carries start + term; regenerating corrects it.
      const maturityDate = scheduledDueDate({ startDate, firstPaymentDate }, termMonths);

      await storage.updateNote(noteId, { amortizationSchedule: schedule, maturityDate }, org.id);
      
      const totalInterest = schedule.reduce((sum, s) => sum + s.interest, 0);
      
      res.json({
        noteId,
        schedule,
        summary: {
          totalPayments: schedule.length,
          paidPayments: schedule.filter((s) => s.status === "paid").length,
          totalInterest: Number(totalInterest.toFixed(2)),
          payoffDate: schedule.length > 0 ? schedule[schedule.length - 1].dueDate : null,
          originalPrincipal: principal,
          monthlyPayment,
          interestRate: annualRate,
        }
      });
    } catch (err) {
      logger.error("Error generating schedule", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  // ============================================
  // PHASE 6.2: DUNNING & LATE PAYMENT ROUTES
  // ============================================

  api.get("/api/notes/:id/dunning", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const noteId = Number(routeParam(req.params.id));
      const note = await storage.getNote(org.id, noteId);
      if (!note || !(await mayOpenRecord(org.id, await leadViewerForRequest(req), { noteId }))) return Errors.notFound(res, "Note");

      const reminders = await storage.getRemindersForNote(org.id, noteId);
      // Delinquency is DERIVED from the payment record at read time (the
      // installment the payment path left due), never echoed from the stored
      // days_delinquent / delinquency_status columns, which are only as fresh
      // as the last sweep or posting.
      const derived = deriveServicedDelinquency(note, await lenderCalendarDay(org.id));
      const daysDelinquent = derived.daysDelinquent;

      let dunningStage = "current";
      if (daysDelinquent > 0 && daysDelinquent <= 15) dunningStage = "friendly_reminder";
      else if (daysDelinquent > 15 && daysDelinquent <= 30) dunningStage = "formal_notice";
      else if (daysDelinquent > 30 && daysDelinquent <= 60) dunningStage = "final_warning";
      else if (daysDelinquent > 60) dunningStage = "default_notice";

      const missedPayments = derived.installmentsPastDue;
      const pastDueAmount = missedPayments * Number(note.monthlyPayment);

      res.json({
        noteId,
        delinquencyDeterminable: derived.determinable,
        delinquencyStatus: derived.delinquencyStatus,
        daysDelinquent,
        dunningStage,
        reminderCount: note.reminderCount || 0,
        lastReminderSentAt: note.lastReminderSentAt,
        pastDueAmount,
        missedPayments,
        history: reminders.map(r => ({
          id: r.id,
          date: r.sentAt || r.scheduledFor,
          type: r.type,
          stage: r.type === 'final_warning' ? 'final_warning' : 
                 r.type === 'late' ? 'formal_notice' : 
                 r.type === 'due' ? 'friendly_reminder' : 'upcoming',
          channel: r.channel,
          status: r.status,
          content: r.content,
        })),
      });
    } catch (err) {
      logger.error("Error getting dunning info", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.post("/api/notes/:id/dunning", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const noteId = Number(routeParam(req.params.id));
      const { action, stage, notes: actionNotes } = req.body;
      
      const note = await storage.getNote(org.id, noteId);
      if (!note) return Errors.notFound(res, "Note");
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { noteId }))) return Errors.notFound(res, "Note");

      const validActions = ["send_reminder", "escalate", "record_contact", "waive_fee", "set_payment_plan"];
      if (!validActions.includes(action)) {
        return Errors.badRequest(res, "Invalid dunning action");
      }
      
      if (action === "send_reminder" || action === "escalate") {
        const reminderType = stage || "late";
        const result = await financeAgentService.sendManualReminder(noteId, org.id, reminderType);
        
        if (!result.success) {
          return Errors.badRequest(res, result.error);
        }

        // `result.success` means a reminder ROW was created — not that anything
        // reached the borrower. This answered "Reminder sent successfully" for
        // a reminder the rail refused, one with no contact on file, and a
        // letter nobody mailed. Report the dispatch outcome instead.
        res.json(reminderOutcomeBody(action, result));
      } else {
        const reminder = await storage.createPaymentReminder({
          organizationId: org.id,
          noteId,
          borrowerId: note.borrowerId,
          type: action === "record_contact" ? "contact_logged" : action,
          scheduledFor: clock.now(),
          channel: "manual",
          content: actionNotes || `Manual action: ${action}`,
          status: "completed",
        });
        
        res.json({
          success: true,
          action,
          reminderId: reminder.id,
          message: `Action '${action}' recorded successfully`
        });
      }
    } catch (err) {
      logger.error("Error creating dunning action", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.get("/api/payment-reminders", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { noteId, status, type } = req.query;
      const viewer = await leadViewerForRequest(req);
      
      let reminders;
      if (noteId) {
        // 2026-06-10 (T0-2 sweep): verify note ownership — this branch
        // previously returned any org's reminders for a guessed noteId.
        const note = await storage.getNote(org.id, Number(noteId));
        if (!note || !(await mayOpenRecord(org.id, viewer, { noteId: note.id }))) return Errors.notFound(res, "Note");
        reminders = await storage.getRemindersForNote(org.id, Number(noteId));
      } else {
        reminders = await visiblePage(
          viewer,
          { limit: 100 },
          (limit, offset) => storage.getPendingReminders(org.id, limit, offset),
          (rows) => linkedVisibleTo(org.id, viewer, rows),
        );
      }
      
      if (status) {
        reminders = reminders.filter(r => r.status === status);
      }
      if (type) {
        reminders = reminders.filter(r => r.type === type);
      }
      
      res.json(reminders);
    } catch (err) {
      logger.error("Error getting payment reminders", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.put("/api/payment-reminders/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const reminderId = Number(routeParam(req.params.id));
      // Task #2: IDOR prevention — verify reminder belongs to requesting org
      const [existing] = await db.select({ id: paymentReminders.id, noteId: paymentReminders.noteId })
        .from(paymentReminders)
        .where(and(eq(paymentReminders.id, reminderId), eq(paymentReminders.organizationId, org.id)))
        .limit(1);
      if (!existing || !(await mayOpenRecord(org.id, await leadViewerForRequest(req), { noteId: existing.noteId }))) return Errors.notFound(res, "Payment reminder");
      const { status, content, channel } = req.body;

      const updates: any = {};
      if (status) updates.status = status;
      if (content) updates.content = content;
      if (channel) updates.channel = channel;
      if (status === "cancelled") updates.failureReason = req.body.reason || "Manually cancelled";

      const updated = await storage.updatePaymentReminder(reminderId, updates, org.id);

      try {
        const user = req.user;
        const userId = user?.id || user?.id;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: userId?.toString() || null,
          action: "update",
          entityType: "payment_reminder",
          entityId: reminderId,
          changes: { after: updates, fields: Object.keys(updates) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(updated);
    } catch (err) {
      logger.error("Error updating reminder", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.get("/api/finance/health", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const health = await storage.getFinancePortfolioHealth(org.id);
    res.json(health);
  });

  api.post("/api/finance/process", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const result = await financeAgentService.processOrganizationNotes(org.id);
      res.json(result);
    } catch (err) {
      logger.error("Error processing finance agent", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  // ============================================
  // FINANCIAL DASHBOARD API (Portfolio Analytics)
  // ============================================

  api.get("/api/finance/portfolio-summary", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      // Real book only (quality directive 2026-09-29): "Try with sample
      // data" seeds notes, payments and CLOSED deals; this summary counted
      // them, so a demo workspace showed collected fees and a note portfolio
      // no customer earned. The sample book is counted separately below so
      // the page can say it is not included.
      const allNotes = await readAllNotes(org.id, { realOnly: true });
      const allPayments = await readAllPayments(org.id, { realOnly: true });
      const now = clock.now();
      // Late is counted by calendar day, the same day the Finance tiles use.
      const asOf = await lenderCalendarDay(org.id);

      // Founder ruling 2026-12-20, item 5: the population is the OPEN notes
      // `classifyNote` names (stored "active" or "delinquent"), the same book
      // the Finance tiles count. `activeNotes` keeps its response name; a
      // stored-"delinquent" note is still owed and is counted in it.
      const activeNotes = openNotes(allNotes, now);
      const storedActiveNotes = allNotes.filter(n => n.status === 'active');
      const storedDelinquentNotes = allNotes.filter(n => n.status === 'delinquent');
      const paidOffNotes = allNotes.filter(n => n.status === 'paid_off');
      const defaultedNotes = allNotes.filter(n => n.status === 'defaulted');
      const pendingNotes = allNotes.filter(n => n.status === 'pending');

      const totalPortfolioValue = activeNotes.reduce((sum, n) => sum + Number(n.currentBalance || 0), 0);
      const totalMonthlyPayment = activeNotes.reduce((sum, n) => sum + Number(n.monthlyPayment || 0), 0);
      const totalOriginalPrincipal = allNotes.reduce((sum, n) => sum + Number(n.originalPrincipal || 0), 0);

      const avgInterestRate = activeNotes.length > 0
        ? activeNotes.reduce((sum, n) => sum + Number(n.interestRate || 0), 0) / activeNotes.length
        : 0;

      const statusBreakdown = [
        { status: 'active', count: storedActiveNotes.length, value: storedActiveNotes.reduce((s, n) => s + Number(n.currentBalance || 0), 0) },
        // By STORED status: a note stored "delinquent" had no slice at all.
        { status: 'delinquent', count: storedDelinquentNotes.length, value: storedDelinquentNotes.reduce((s, n) => s + Number(n.currentBalance || 0), 0) },
        { status: 'paid_off', count: paidOffNotes.length, value: 0 },
        { status: 'defaulted', count: defaultedNotes.length, value: defaultedNotes.reduce((s, n) => s + Number(n.currentBalance || 0), 0) },
        { status: 'pending', count: pendingNotes.length, value: pendingNotes.reduce((s, n) => s + Number(n.currentBalance || 0), 0) },
      ];

      // Monthly cash flow for last 12 months — plus principal/interest/late-fee
      // splits per month for Tufte small-multiple display on the note-investor
      // persona hero. Backwards-compatible: monthlyCashFlow stays the same
      // shape, the new monthlyBreakdownByType field is additive.
      const monthlyCashFlow: { month: string; amount: number }[] = [];
      const monthlyBreakdownByType: { month: string; principal: number; interest: number; lateFees: number; total: number }[] = [];
      // The lender's own months: a payment on the evening of the 31st is this one's.
      const months = monthsUpTo(now, 12, org.timezone);
      for (const { month: monthLabel, startsAt, endsBefore } of months) {
        const monthPayments = allPayments.filter(p => {
          const d = p.paymentDate ? new Date(p.paymentDate) : null;
          return d && d >= startsAt && d < endsBefore && paymentCounts(p);
        });
        const amount = monthPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
        const principal = monthPayments.reduce((s, p) => s + Number(p.principalAmount || 0), 0);
        const interest = monthPayments.reduce((s, p) => s + Number(p.interestAmount || 0), 0);
        const lateFees = monthPayments.reduce((s, p) => s + Number((p as any).lateFeeAmount || 0), 0);
        monthlyCashFlow.push({ month: monthLabel, amount: Math.round(amount * 100) / 100 });
        monthlyBreakdownByType.push({
          month: monthLabel,
          principal: Math.round(principal * 100) / 100,
          interest: Math.round(interest * 100) / 100,
          lateFees: Math.round(lateFees * 100) / 100,
          total: Math.round(amount * 100) / 100,
        });
      }

      // Persona-shaped derivations. Backwards-compatible — existing payload
      // shape stays untouched and these fields are additive.

      // Note-investor / servicer: delinquency snapshot. Late is what
      // `classifyNote` says (stored "delinquent" OR a day or more past due),
      // over the open notes — exactly the Finance tiles' late count.
      const { delinquentCount, delinquencyRate } = portfolioDelinquency(allNotes, asOf);

      // Net inflow MTD — sum of completed payments this calendar month.
      const thisMonth = months[months.length - 1];
      // A closing or sale date somebody picked is that day everywhere, the 1st included.
      const isThisMonth = (at: Date | string) => recordedDay(at, org.timezone).slice(0, 7) >= thisMonth.month;
      const netInflowMtd = allPayments
        .filter(p => paymentCounts(p) && p.paymentDate && new Date(p.paymentDate) >= thisMonth.startsAt)
        .reduce((s, p) => s + Number(p.amount || 0), 0);

      // Wholesaler: assignment fees, by the rule the profit reports share
      // (server/storage/assignmentFees.ts). A closed deal with no signed
      // assignment contributes no fee rather than its price.
      // avgFeePerClose is null until a deal has closed: an average over no
      // closes is not $0, it does not exist (the hero renders "—"). The whole
      // block is null when the read FAILED — failed is not empty, so a broken
      // read never reaches the customer as a row of real-looking zeros.
      let assignmentFees: {
        mtdClosedFees: number;
        pendingCount: number;
        pendingFees: number;
        avgFeePerClose: number | null;
        closedCount: number;
      } | null = null;
      try {
        const { earned, pending } = await readAssignmentFees(org.id, org.timezone);
        const total = (fees: Array<{ feeCents: number }>) => fees.reduce((sum, fee) => sum + fee.feeCents, 0);
        assignmentFees = {
          mtdClosedFees: total(earned.filter((f) => f.day !== null && f.day.slice(0, 7) >= thisMonth.month)) / 100,
          pendingCount: pending.length,
          pendingFees: total(pending) / 100,
          avgFeePerClose: earned.length > 0 ? Math.round(total(earned) / earned.length) / 100 : null,
          closedCount: earned.length,
        };
      } catch (err) {
        logger.warn("portfolio-summary: assignment fees unavailable", { organizationId: org.id, error: err instanceof Error ? err.message : String(err) });
        assignmentFees = null;
      }

      // Flipper / subdivider / landlord: project P&L summary. Compute net
      // (listPrice or salePrice − purchasePrice) per property and surface
      // the three with the largest realized/projected net.
      // grossMarginPct is null until something has SOLD: a margin over no
      // sales is not 0%, it does not exist (the hero renders "—"). The block
      // is null when the read failed — failed is not empty.
      // A property with no recorded purchase price has no profit to show: it
      // used to count as bought for $0, so its whole price read as profit. A
      // blank column is null; a real $0 (inherited land) is stored as "0" and
      // counts. netMtd is null when every sale this month was left out.
      let projects: {
        netMtd: number | null;
        grossMarginPct: number | null;
        salesWithoutPurchasePrice: number;
        top: Array<{ id: number; label: string; net: number; status: string; projected: boolean }>;
      } | null = null;
      try {
        const properties = await readAllProperties(org.id, { realOnly: true });
        // Realized figures use the SOLD price only. A list price is an ask,
        // not a sale: it was counted as sale proceeds in the gross margin
        // and as "net" (quality directive 2026-09-29).
        const hasPurchasePrice = (p: { purchasePrice: string | null }) => p.purchasePrice != null && p.purchasePrice !== "";
        const salesWithoutCost = properties.filter((p) => !hasPurchasePrice(p) && p.soldPrice != null && p.soldPrice !== "");
        const projectRows = properties
          .filter(hasPurchasePrice)
          .map((p: any) => {
            const buy = Number(p.purchasePrice);
            const sold = p.soldPrice != null && p.soldPrice !== "" ? Number(p.soldPrice) : null;
            const sell = sold ?? Number(p.listPrice || 0);
            const net = sell - buy;
            return {
              id: p.id,
              label: [p.county, p.state].filter(Boolean).join(', ') || `Project #${p.id}`,
              net: Math.round(net * 100) / 100,
              status: p.status || 'unknown',
              buy,
              sell,
              realized: sold !== null,
              soldAt: p.soldDate || p.updatedAt,
            };
          });
        const soldThisMonth = projectRows.filter(p => p.realized && p.status === 'sold' && p.soldAt && isThisMonth(p.soldAt));
        const unknownThisMonth = salesWithoutCost.some((p) => {
          const at = p.soldDate || p.updatedAt;
          return p.status === "sold" && at && isThisMonth(at);
        });
        const netMtd = soldThisMonth.length === 0 && unknownThisMonth ? null : soldThisMonth.reduce((s, p) => s + p.net, 0);
        const realizedRows = projectRows.filter(p => p.realized);
        const totalBuy = realizedRows.reduce((s, p) => s + p.buy, 0);
        const totalSell = realizedRows.reduce((s, p) => s + p.sell, 0);
        const grossMarginPct = totalSell > 0 ? ((totalSell - totalBuy) / totalSell) * 100 : null;
        const active = projectRows.filter(p => p.status !== 'sold');
        // Unsold projects: net at the ASKING price — flagged projected.
        const top = active
          .sort((a, b) => b.net - a.net)
          .slice(0, 3)
          .map(p => ({ id: p.id, label: p.label, net: p.net, status: p.status, projected: !p.realized }));
        projects = {
          netMtd: netMtd === null ? null : Math.round(netMtd * 100) / 100,
          grossMarginPct: grossMarginPct === null ? null : Math.round(grossMarginPct * 10) / 10,
          salesWithoutPurchasePrice: salesWithoutCost.length,
          top,
        };
      } catch (err) {
        if ((err as { statusCode?: number } | null)?.statusCode === 413) throw err;
        logger.warn("portfolio-summary: project P&L unavailable", { organizationId: org.id, error: err instanceof Error ? err.message : String(err) });
        projects = null;
      }

      // H-DEF-4: the acquired book joins this shared surface, labelled as
      // its own book — never silently merged into the serviced figures
      // above (the books differ in money representation and id type).
      const acquiredRows = await db.select().from(acquiredNotesTable).where(eq(acquiredNotesTable.organizationId, org.id));
      const acquiredPayments = await db.select().from(acquiredNotePaymentsTable).where(eq(acquiredNotePaymentsTable.organizationId, org.id));
      const acquiredBook = summarizeAcquiredBook(acquiredRows, acquiredPayments, now, asOf);

      res.json({
        totalNotes: allNotes.length,
        activeNotes: activeNotes.length,
        totalPortfolioValue,
        totalMonthlyPayment,
        totalOriginalPrincipal,
        averageInterestRate: avgInterestRate,
        statusBreakdown,
        monthlyCashFlow,
        // Per-book breakdown (H-DEF-4): every figure carries its book.
        // The pre-existing top-level figures are the seller-finance book,
        // unchanged for existing clients; `byBook.sellerFinance` restates
        // them under their label.
        byBook: {
          sellerFinance: {
            book: SELLER_FINANCE_BOOK_ID,
            totalNotes: allNotes.length,
            activeNotes: activeNotes.length,
            totalPortfolioValue,
            totalMonthlyPayment,
            totalOriginalPrincipal,
            delinquentCount,
            delinquencyRate: Math.round(delinquencyRate * 10) / 10,
          },
          acquired: acquiredBook,
        },
        // Persona-typed additive fields — clients that don't read them keep
        // working unchanged.
        monthlyBreakdownByType,
        delinquentCount,
        delinquencyRate: Math.round(delinquencyRate * 10) / 10,
        netInflowMtd: Math.round(netInflowMtd * 100) / 100,
        assignmentFees,
        projects,
        sampleExcluded: await countSampleBook(org.id),
      });
    } catch (err) {
      logger.error("Error getting portfolio summary", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.get("/api/finance/delinquency", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      // Real book only — a sample note is not a delinquent borrower.
      const allNotes = await readAllNotes(org.id, { realOnly: true });

      const asOf = await lenderCalendarDay(org.id);

      // Founder ruling 2026-12-20, item 5: the aging is `classifyNote`'s.
      // Population = open notes (stored "active" or "delinquent"); every late
      // note sits in a late bucket by its calendar-day `daysPastDue`; a note
      // with no due date is "unknown", not "current".
      const aging = agingReport(allNotes, asOf);
      const agingBuckets = aging.buckets;
      const delinquentNotes = aging.late;
      const delinquencyRate = aging.delinquencyRate;
      const atRiskAmount = aging.atRiskAmount;

      const allPayments = await readAllPayments(org.id, { realOnly: true });
      const completedPayments = allPayments.filter(paymentCounts);
      const totalPrincipalCollected = completedPayments.reduce((sum, p) => sum + Number(p.principalAmount || 0), 0);
      const totalInterestCollected = completedPayments.reduce((sum, p) => sum + Number(p.interestAmount || 0), 0);

      const monthlyBreakdown: { month: string; principal: number; interest: number }[] = [];
      monthsUpTo(clock.now(), 12, org.timezone).forEach(({ month, startsAt, endsBefore }) => {
        const monthPayments = completedPayments.filter(p => {
          const pd = new Date(p.paymentDate);
          return pd >= startsAt && pd < endsBefore;
        });
        const monthName = new Date(`${month}-01T00:00:00.000Z`).toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });
        monthlyBreakdown.push({
          month: monthName,
          principal: monthPayments.reduce((s, p) => s + Number(p.principalAmount || 0), 0),
          interest: monthPayments.reduce((s, p) => s + Number(p.interestAmount || 0), 0),
        });
      });

      const servicedAgingBuckets = {
        current: { count: agingBuckets.current.length, value: agingBuckets.current.reduce((s, n) => s + Number(n.currentBalance || 0), 0) },
        days30: { count: agingBuckets.days30.length, value: agingBuckets.days30.reduce((s, n) => s + Number(n.currentBalance || 0), 0) },
        days60: { count: agingBuckets.days60.length, value: agingBuckets.days60.reduce((s, n) => s + Number(n.currentBalance || 0), 0) },
        // 61–90 days. days90Plus below is now truly past 90 (it used to hold 61+).
        days90: { count: agingBuckets.days90.length, value: agingBuckets.days90.reduce((s, n) => s + Number(n.currentBalance || 0), 0) },
        days90Plus: { count: agingBuckets.days90Plus.length, value: agingBuckets.days90Plus.reduce((s, n) => s + Number(n.currentBalance || 0), 0) },
        // Additive: open notes with no due date — they used to be counted "current".
        unknown: { count: agingBuckets.unknown.length, value: agingBuckets.unknown.reduce((s, n) => s + Number(n.currentBalance || 0), 0) },
      };

      // H-DEF-4: the acquired book's delinquency, labelled as its own
      // book and derived live from nextPaymentDate (never the stored
      // days_delinquent column — H-DEF-3). Not merged into the serviced
      // figures above.
      const acquiredRowsD = await db.select().from(acquiredNotesTable).where(eq(acquiredNotesTable.organizationId, org.id));
      const acquiredPaymentsD = await db.select().from(acquiredNotePaymentsTable).where(eq(acquiredNotePaymentsTable.organizationId, org.id));
      const acquiredBookDelinquency = acquiredDelinquency(acquiredRowsD, acquiredPaymentsD, asOf);

      res.json({
        delinquencyRate,
        atRiskAmount,
        totalDelinquentNotes: delinquentNotes.length,
        agingBuckets: servicedAgingBuckets,
        totalPrincipalCollected,
        totalInterestCollected,
        monthlyBreakdown,
        byBook: {
          sellerFinance: {
            book: SELLER_FINANCE_BOOK_ID,
            delinquencyRate,
            atRiskAmount,
            totalDelinquentNotes: delinquentNotes.length,
            agingBuckets: servicedAgingBuckets,
          },
          acquired: acquiredBookDelinquency,
        },
      });
    } catch (err) {
      logger.error("Error getting delinquency metrics", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.get("/api/finance/projections", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      // Real book only — projections from a fixture are not the customer's.
      const allNotes = await readAllNotes(org.id, { realOnly: true });
      const allPayments = await readAllPayments(org.id, { realOnly: true });

      // Founder ruling 2026-12-20, item 5: the open notes, as portfolio-summary.
      const activeNotes = openNotes(allNotes, clock.now());
      const completedPayments = allPayments.filter(paymentCounts);

      const totalInvested = allNotes.reduce((sum, n) => sum + Number(n.originalPrincipal || 0), 0);
      const totalCollected = completedPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
      const totalInterestEarned = completedPayments.reduce((sum, p) => sum + Number(p.interestAmount || 0), 0);

      const firstPaymentDate = completedPayments.length > 0
        // A loop, not Math.min(...spread): the spread overflows the call
        // stack near 130k payments now that the whole book is read.
        ? new Date(completedPayments.reduce((min, p) => Math.min(min, new Date(p.paymentDate).getTime()), Infinity))
        : null;

      let annualYield = 0;
      let cashOnCashReturn = 0;

      if (firstPaymentDate && totalInvested > 0) {
        const yearsActive = Math.max(0.083, (clock.nowMs() - firstPaymentDate.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
        annualYield = (totalInterestEarned / totalInvested / yearsActive) * 100;
        cashOnCashReturn = (totalCollected / totalInvested) * 100;
      }

      const projectedIncome: { month: string; expectedPayments: number; principal: number; interest: number }[] = [];
      const now = zoneToday(org.timezone);

      for (let i = 0; i < 12; i++) {
        const projMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i + 1, 1));
        const monthName = projMonth.toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });

        let monthlyPrincipal = 0;
        let monthlyInterest = 0;
        let activeForMonth = 0;

        activeNotes.forEach(note => {
          const maturityDate = note.maturityDate ? new Date(note.maturityDate) : null;
          if (maturityDate && projMonth > maturityDate) return;

          activeForMonth++;
          const monthlyPayment = Number(note.monthlyPayment || 0);
          const interestRate = Number(note.interestRate || 0) / 100 / 12;
          const balance = Number(note.currentBalance || 0);

          const monthInterest = balance * interestRate;
          const monthPrincipal = monthlyPayment - monthInterest;

          monthlyInterest += Math.max(0, monthInterest);
          monthlyPrincipal += Math.max(0, monthPrincipal);
        });

        projectedIncome.push({
          month: monthName,
          expectedPayments: monthlyPrincipal + monthlyInterest,
          principal: monthlyPrincipal,
          interest: monthlyInterest,
        });
      }

      const totalExpectedInterest = activeNotes.reduce((sum, note) => {
        const schedule = note.amortizationSchedule || [];
        const pendingPayments = schedule.filter((p: any) => p.status === 'pending' || p.status === 'late');
        return sum + pendingPayments.reduce((s: number, p: any) => s + Number(p.interest || 0), 0);
      }, 0);

      const totalPaymentsRemaining = activeNotes.reduce((sum, note) => {
        const schedule = note.amortizationSchedule || [];
        return sum + schedule.filter((p: any) => p.status === 'pending' || p.status === 'late').length;
      }, 0);

      res.json({
        totalInvested,
        totalCollected,
        totalInterestEarned,
        annualYield,
        cashOnCashReturn,
        projectedIncome,
        amortizationSummary: {
          totalExpectedInterest,
          totalPaymentsRemaining,
          activeNotes: activeNotes.length,
        },
      });
    } catch (err) {
      logger.error("Error getting projections", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  // ============================================
  // PAYMENTS
  // ============================================

  // GET /api/payments — list payments, optionally filtered by noteId
  api.get("/api/payments", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const noteId = req.query.noteId ? Number(req.query.noteId) : undefined;
      // The org-wide ledger (FinanceBook) reads EVERY payment (DEFECT-0170
      // audit): getPayments(orgId) stops silently at 5000 while the ledger's
      // notes were whole, so its running balance mixed two populations.
      const result = noteId ? await readNotePayments(org.id, noteId) : await readAllPayments(org.id);
      res.json(result);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // POST /api/payments — record a payment against a note
  api.post("/api/payments", isAuthenticated, getOrCreateOrg, requireRole(["owner", "admin"]), async (req, res) => {
    try {
      const org = req.organization;
      // The lender recording money received outside a processor (a check,
      // cash, a wire). It posts through THE serviced-note rule — the portal's,
      // the webhook's, Payment Links' — so the installment and due date move,
      // the late-fee rule applies, and payment.received fires (audit of
      // 224a5c0: this route lowered the balance and nothing else, leaving the
      // note overdue and autopay free to debit the same installment). Owner
      // or admin only, as the acquired-note ledger is: a payment lowers a
      // balance and can mark a note paid off.
      //
      // One payment, once: the Idempotency-Key is required and becomes the
      // row's unique transactionId. A retry is answered with the payment
      // already recorded; the key reused for a different payment is refused.
      const rawKey = req.headers?.["idempotency-key"];
      if (typeof rawKey !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(rawKey)) {
        return Errors.badRequest(res, "An Idempotency-Key header (8-128 letters, digits, '-' or '_') is required to record a payment");
      }
      // Only these fields are read from the body. The split, the fee, the
      // status and the identity are the server's. The date is the day the
      // money was RECEIVED: the lender may name it (a check that arrived on
      // the 3rd, entered on the 12th), and the late-fee rule measures from it
      // — otherwise a payment made in time was charged a fee for the days it
      // sat waiting to be typed in (DEFECT-0265 (3)). Absent, it is today.
      const body = z
        .object({
          noteId: z.coerce.number().int().positive(),
          amount: z.union([z.string(), z.number()]),
          paymentMethod: z.enum(["ach", "card", "check", "cash", "wire", "other"]).default("other"),
          receivedDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .refine((v) => isCalendarDate(v), "That date does not exist")
            .optional(),
          // The lender says this money is extra principal: no interest, no
          // installment, no due date.
          extraPrincipal: z.boolean().default(false),
        })
        .safeParse(req.body ?? {});
      if (!body.success) {
        if (body.error.issues.some((i) => i.path[0] === "receivedDate")) {
          return Errors.badRequest(res, "receivedDate must be a real calendar date (YYYY-MM-DD)");
        }
        return Errors.badRequest(res, "noteId, amount and a known paymentMethod are required");
      }
      const { noteId, paymentMethod, extraPrincipal } = body.data;
      const transactionId = handPaymentTransactionId(org.id, rawKey, extraPrincipal);
      const isThisPayment = (p: { noteId: number; amount: string; transactionId: string | null }) =>
        p.noteId === noteId && p.transactionId === transactionId && decimalDollarsToCents(p.amount) === amountCents;

      const note = await storage.getNote(org.id, noteId);
      if (!note) return Errors.notFound(res, "Note");
      const received = receivedAtFor(body.data.receivedDate, clock.now(), note.startDate ?? null);
      if (!received.ok) return Errors.badRequest(res, received.message);
      const receivedAt = received.at;
      let amountCents: number;
      try {
        amountCents = decimalDollarsToCents(body.data.amount);
      } catch {
        return Errors.badRequest(res, "amount must be a dollar amount");
      }
      if (!(amountCents > 0)) return Errors.badRequest(res, "amount must be greater than zero");

      // A retry is answered BEFORE anything is measured or written: the
      // first attempt may have paid the note off, and the payoff guard would
      // then refuse the retry as "more than the payoff" instead of replaying
      // it (audit of 9ed61f4).
      const [prior] = await db
        .select({ id: paymentsTable.id, noteId: paymentsTable.noteId, amount: paymentsTable.amount, transactionId: paymentsTable.transactionId })
        .from(paymentsTable)
        // Under either kind: the key names one payment, extra principal or not.
        .where(and(
          eq(paymentsTable.organizationId, org.id),
          inArray(paymentsTable.transactionId, [true, false].map((extra) => handPaymentTransactionId(org.id, rawKey, extra))),
        ))
        .limit(1);
      if (prior) {
        if (isThisPayment(prior)) {
          const [row] = await db
            .select()
            .from(paymentsTable)
            .where(and(eq(paymentsTable.organizationId, org.id), eq(paymentsTable.id, prior.id)))
            .limit(1);
          return res.json({ ...row, replayed: true });
        }
        return sendError(res, 409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for a different payment. Nothing was recorded.", {
          recordedPaymentId: prior.id,
        });
      }

      // Money is recorded against a note being serviced. A paid-off or
      // closed note takes no payment here — and no late fee is assessed on
      // it by the attempt (audit of 9ed61f4: the pre-guard assessment could
      // create a fee on a paid-off note). A defaulted note does: that money
      // is a cure (audit of 1694a0b).
      const { servicedNoteTakesPayment } = await import("./services/borrower/portalPaymentPosting");
      if (!servicedNoteTakesPayment(note.status)) {
        return Errors.badRequest(res, `This note is ${note.status}; it takes no payment here.`);
      }
      // An ACH debit for this note already in flight is paying the
      // installment: recording money by hand now would advance it twice
      // (DEFECT-0265). Record it once the debit settles, or after it fails.
      const { ACH_IN_FLIGHT_STATUSES } = await import("./services/notes/servicedLateFees");
      const [inFlight] = await db
        .select({ id: achDebitAttempts.id, status: achDebitAttempts.status })
        .from(achDebitAttempts)
        .where(
          and(
            eq(achDebitAttempts.organizationId, org.id),
            eq(achDebitAttempts.noteId, note.id),
            inArray(achDebitAttempts.status, ACH_IN_FLIGHT_STATUSES),
          ),
        )
        .limit(1);
      if (inFlight) {
        return sendError(res, 409, "ACH_DEBIT_IN_FLIGHT", "An autopay debit for this note is still processing. Record a payment once it settles (or fails), so the installment is not paid twice.", {
          achAttemptId: inFlight.id,
          achStatus: inFlight.status,
        });
      }
      // More than the payoff is refused rather than posted with an unapplied
      // excess: the lender is recording money by hand and can record the right
      // amount (the portal cannot un-send a card charge). The posting rule
      // measures it, under the note's row lock and with the allocation it is
      // about to post, so the guard and the posting are one number: the payoff
      // the quote gives for the day the money was received, late fees included.
      const { postServicedNotePayment, AchDebitInFlightError, ExtraPrincipalTooMuchError, MoreThanPayoffError } = await import("./services/borrower/portalPaymentPosting");
      let result: Awaited<ReturnType<typeof postServicedNotePayment>>;
      try {
        result = await postServicedNotePayment({
          note,
          amountCents,
          transactionId,
          source: "operator_recorded",
          paymentMethod,
          now: receivedAt,
          sendReceipt: false,
          // The check above is a fast path; this is the one that holds. It
          // runs under the note's row lock, so a debit claimed after the
          // check above is still seen (DEFECT-0265).
          refuseIfAchDebitInFlight: true,
          refuseMoreThanPayoff: true,
          ...(extraPrincipal ? { extraPrincipal } : {}),
        });
      } catch (postErr) {
        if (postErr instanceof ExtraPrincipalTooMuchError) {
          const owed = postErr.principalOwedCents;
          return Errors.badRequest(
            res,
            amountCents > owed
              ? `Extra principal cannot be more than the $${(owed / 100).toFixed(2)} of principal owed.`
              : "This would pay off the whole balance. Record it as a regular payment, so the interest owed since the last payment is settled too.",
            { principalOwedCents: owed },
          );
        }
        if (postErr instanceof MoreThanPayoffError) {
          return Errors.badRequest(res, "This amount is more than the note's payoff. Record the payoff amount, and return or apply the excess outside this form.", {
            payoffCents: postErr.payoffCents,
            lateFeesIncludedCents: postErr.lateFeesIncludedCents,
          });
        }
        if (postErr instanceof AchDebitInFlightError) {
          return sendError(res, 409, "ACH_DEBIT_IN_FLIGHT", "An autopay debit for this note is still processing. Record a payment once it settles (or fails), so the installment is not paid twice.", {
            achAttemptId: postErr.achAttemptId,
            achStatus: postErr.achStatus,
          });
        }
        throw postErr;
      }

      if (result.outcome === "already_recorded") {
        const prior = result.payment;
        if (isThisPayment(prior)) return res.json({ ...prior, replayed: true });
        return sendError(res, 409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for a different payment. Nothing was recorded.", {
          recordedPaymentId: prior.id,
        });
      }

      try {
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: req.user?.id?.toString() || null,
          action: "create",
          entityType: "payment",
          entityId: result.payment.id,
          // The note before and after is what reversing this payment goes back
          // to (noteAroundPayment reads it).
          changes: {
            before: { noteStatus: result.note.statusBefore, nextPaymentDate: result.note.nextPaymentDateBefore },
            after: {
              noteId, amountCents, paymentMethod, installment: result.installment,
              noteStatus: result.note.statusAfter,
              nextPaymentDate: result.note.nextPaymentDateAfter,
              scheduleRowsMarked: result.note.scheduleRowsMarked,
            },
            fields: ["noteId", "amount", "paymentMethod"],
          },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.status(201).json({
        ...result.payment,
        installment: result.installment,
        nextPaymentDate: result.nextPaymentDate,
        remainingBalanceCents: result.remainingBalanceCents,
        lateFeeCents: result.lateFeeCents,
        unappliedCents: result.unappliedCents,
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // POST /api/payments/:id/reverse — take back a payment recorded by hand
  // (the check bounced, or it was a mistake), or a card payment whose dispute
  // the lender lost. Bookkeeping only: no money moves.
  // The same roles as recording one. A payment has one reversal, so a retry or
  // a double click answers with the one already recorded.
  api.post("/api/payments/:id/reverse", isAuthenticated, getOrCreateOrg, requireRole(["owner", "admin"]), async (req, res) => {
    try {
      const org = req.organization;
      const paymentId = Number(routeParam(req.params.id));
      if (!Number.isSafeInteger(paymentId) || paymentId <= 0) return Errors.badRequest(res, "Invalid payment ID");
      const body = z.object({ reason: z.enum([...HAND_REVERSAL_REASONS, DISPUTE_LOST_REASON]) }).safeParse(req.body ?? {});
      if (!body.success) return Errors.badRequest(res, "Say why: the payment bounced, or it was entered by mistake.");
      const { reason } = body.data;

      const { reverseHandRecordedPayment } = await import("./services/borrower/portalPaymentPosting");
      const { bookLostDispute } = await import("./services/borrower/lostDispute");
      const result =
        reason === DISPUTE_LOST_REASON
          ? await bookLostDispute({ organizationId: org.id, paymentId })
          : await reverseHandRecordedPayment({
              organizationId: org.id,
              paymentId,
              reason,
              around: await noteAroundPayment(org.id, paymentId),
            });
      if (result.outcome === "not_found") return Errors.notFound(res, "Payment");
      if (result.outcome === "refused") return sendError(res, 409, result.code, result.message);
      if (result.outcome === "already_reversed") return res.json({ ...result.reversal, replayed: true });

      try {
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: req.user?.id?.toString() || null,
          action: "update",
          entityType: "payment",
          entityId: paymentId,
          changes: {
            before: { status: "completed" },
            after: { status: result.reversal.status, reason, reversalPaymentId: result.reversal.id, noteId: result.noteId, noteStatus: result.noteStatus },
            fields: ["status"],
          },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({
        ...result.reversal,
        noteStatus: result.noteStatus,
        remainingBalanceCents: result.balanceCents,
        nextPaymentDate: result.nextPaymentDate,
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================

  // GET /api/finance/ltv-report
  api.get("/api/finance/ltv-report", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { ltvMonitorService } = await import("./services/ltvMonitor");
      const org = req.organization;
      const report = await ltvMonitorService.getOrgLTVReport(org.id, await leadViewerForRequest(req));
      res.json(report);
    } catch (e) {
      Errors.internal(res, e);
    }
  });

  // GET /api/notes/:id/schedule/pdf — Amortization schedule PDF download
  api.get("/api/notes/:id/schedule/pdf", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const noteId = Number(routeParam(req.params.id));
      const note = await storage.getNote(org.id, noteId);
      if (!note) return Errors.notFound(res, "Note");
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { noteId }))) return Errors.notFound(res, "Note");

      const PDFDocument = (await import("pdfkit")).default;
      const doc = new PDFDocument({ margin: 50, size: "LETTER" });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="amortization-schedule-${noteId}.pdf"`);
      doc.pipe(res);

      // Header
      doc.fontSize(18).text("Amortization Schedule", { align: "center" });
      doc.moveDown();

      // Note terms
      const borrower = note.borrowerId ? await storage.getLead(org.id, note.borrowerId) : null;
      const borrowerLabel = borrower ? `${borrower.firstName} ${borrower.lastName}` : "N/A";
      doc.fontSize(10);
      doc.text(`Note ID: ${noteId}`);
      doc.text(`Borrower: ${borrowerLabel}`);
      doc.text(`Principal: $${Number(note.originalPrincipal || 0).toLocaleString()}`);
      doc.text(`Interest Rate: ${note.interestRate}%`);
      doc.text(`Term: ${note.termMonths} months`);
      doc.text(`Monthly Payment: $${Number(note.monthlyPayment || 0).toFixed(2)}`);
      doc.text(`Current Balance: $${Number(note.currentBalance || 0).toLocaleString()}`);
      doc.moveDown();

      // Schedule table
      const schedule = note.amortizationSchedule || [];
      if (schedule.length === 0) {
        doc.text("No amortization schedule available.");
      } else {
        const colWidths = [40, 80, 70, 70, 70, 80];
        const headers = ["#", "Date", "Payment", "Principal", "Interest", "Balance"];
        const startX = 50;
        let y = doc.y;

        // Table header
        doc.font("Helvetica-Bold").fontSize(8);
        headers.forEach((h, i) => {
          const x = startX + colWidths.slice(0, i).reduce((s, w) => s + w, 0);
          doc.text(h, x, y, { width: colWidths[i], align: "right" });
        });
        y += 15;
        doc.moveTo(startX, y).lineTo(startX + colWidths.reduce((s, w) => s + w, 0), y).stroke();
        y += 5;

        doc.font("Helvetica").fontSize(8);
        for (const row of schedule) {
          if (y > 700) { doc.addPage(); y = 50; }
          const values = [
            String(row.paymentNumber || ""),
            // Rows store `dueDate`. It is a calendar date at UTC midnight, so
            // it is printed in UTC: local time shows the day before in the US.
            parseCalendarDate(row.dueDate)?.toLocaleDateString("en-US", { timeZone: "UTC" }) ?? "—",
            `$${Number(row.payment || 0).toFixed(2)}`,
            `$${Number(row.principal || 0).toFixed(2)}`,
            `$${Number(row.interest || 0).toFixed(2)}`,
            `$${Number(row.balance || 0).toFixed(2)}`,
          ];
          values.forEach((v, i) => {
            const x = startX + colWidths.slice(0, i).reduce((s, w) => s + w, 0);
            doc.text(v, x, y, { width: colWidths[i], align: "right" });
          });
          y += 12;
        }
      }

      doc.moveDown(2);
      doc.fontSize(8).fillColor("gray").text(`Generated: ${clock.now().toISOString()}`, { align: "center" });

      doc.end();
    } catch (err) {
      logger.error("Error generating schedule PDF", err instanceof Error ? err : undefined);
      if (!res.headersSent) {
        Errors.internal(res, err);
      }
    }
  });

  // GET /api/finance/ltv/:noteId
  api.get("/api/finance/ltv/:noteId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { ltvMonitorService } = await import("./services/ltvMonitor");
      // The org is REQUIRED, not decorative: `noteId` is a URL parameter, and
      // until 2026-08-18 this route resolved it by primary key alone. Any
      // authenticated user of any org could read another tenant's note balance,
      // property value, LTV and risk alerts. A note outside the caller's org now
      // returns null and answers 404, which is also the right disclosure
      // posture — it does not reveal that the id exists elsewhere.
      const organizationId = getOrganizationId(req as AuthenticatedRequest);
      const noteId = originatedNoteId(routeParam(req.params.noteId));
      if (noteId === null) return Errors.notFound(res, "Note");
      if (!(await mayOpenRecord(organizationId, await leadViewerForRequest(req), { noteId }))) return Errors.notFound(res, "Note");
      const snapshot = await ltvMonitorService.getLTVSnapshot(
        noteId,
        organizationId,
      );
      if (!snapshot) return Errors.notFound(res, "Note");
      res.json(snapshot);
    } catch (e) {
      Errors.internal(res, e);
    }
  });

}
