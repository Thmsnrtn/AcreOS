/**
 * Accounting Routes — Lavender Week 10 monthly-close + Olympia 1099 batch.
 *
 * Founder-gated for v1; later exposed to all org owners (the production-
 * ready surface will include a permission check on the org-membership
 * role rather than the founder flag). The routes are mounted under
 * `/api/accounting/*` from server/routes.ts.
 *
 *   GET  /api/accounting/trial-balance?asOfDate=YYYY-MM-DD
 *   GET  /api/accounting/general-ledger.pdf?from=&to=
 *   GET  /api/accounting/qbo-export?from=&to=&format=iif|json
 *   POST /api/accounting/1099-batch?taxYear=2026
 *   GET  /api/accounting/1099-batch/:jobId
 */

import { Router, type Response } from "express";
import { type AuthenticatedRequest, getOrganization, getClerkAuth } from "./types/request";
import { isFounderIdentity } from "./services/founder";
import { Errors, sendErrorWithFields } from "./utils/errors";
import { logger } from "./utils/logger";
import { stampTraceContext } from "./utils/queueTraceContext";
import { z } from "zod";
import { isValidTaxId, taxIdFormatHint } from "@shared/taxIdentity";
import { generateTrialBalance } from "./services/trialBalance";
import { generateGeneralLedgerPdf } from "./services/glPdfExport";
import { exportLedgerAsIIF, exportLedgerAsQBOJournal } from "./services/qboExport";
import {
  generate1099Batch,
  getForm1099BatchStatus,
} from "./services/form1099Batch";
import { generate1098Batch, taxYearNotEndedCopy, TaxYearNotEndedError } from "./services/form1098Batch";
import { issue1098Forms, withIssueState } from "./services/form1098Issue";
import { recordBorrowerTaxId } from "./services/notes/borrowerTaxId";
import {
  generateInvestorStatementBatch,
  aggregateInvestorIncomeForYear,
} from "./services/investorStatementBatch";
import { TaxIdentityError } from "./services/bookkeeping";
import { requireQualified1099Output, QUALIFIED_1099_PAYLOAD_MARK } from "./services/form1099Refusal";
import { db } from "./db";
import { outbox, organizations } from "@shared/schema";
import { eq } from "drizzle-orm";
import { clock } from "./utils/clock";
import { zoneTodayIso } from "./utils/orgToday";
import { routeParam } from "./utils/routeParams";
import { getUserPermissionContext } from "./utils/permissions";

const router = Router();

/** Founder-only middleware shim — keeps the gate consistent across routes. */
function requireFounder(req: AuthenticatedRequest, res: Response): boolean {
  const user = req.user;
  const userId = getClerkAuth(req)?.userId ?? user?.clerkUserId ?? user?.id ?? null;
  const email = user?.email ?? null;
  if (!isFounderIdentity({ email, userId })) {
    Errors.notFound(res, "Resource");
    return false;
  }
  return true;
}

/**
 * Org-scoped customer-data gate. Owner / admin / founder can use it.
 * Distinct from requireFounder — applied to endpoints that produce
 * the customer's own org-scoped accounting outputs (their own 1099
 * forms, their own investor statements). Trial balance + GL stay
 * founder-only because they're cross-org introspection.
 */
async function requireOrgOwnerOrAdmin(req: AuthenticatedRequest, res: Response): Promise<boolean> {
  if (req.isFounder) return true;
  const user = req.user;
  const userId = getClerkAuth(req)?.userId ?? user?.clerkUserId ?? user?.id ?? null;
  if (isFounderIdentity({ email: user?.email ?? null, userId })) return true;
  // `req.permissionContext` is filled in by the viewer-read-only gate on
  // MUTATING requests and by requirePermission — this router has neither on a
  // GET, so reading the field alone gave every caller, the org's own owner
  // included, a 403 (G11 Defect 5). Resolve the caller's membership the way
  // requirePermission does, and cache it on the request. A caller with no
  // active owner/admin membership still gets the 403.
  let role = (req.permissionContext as { role?: string } | undefined)?.role;
  if (role === undefined && user && req.organization) {
    const context = await getUserPermissionContext(user, req.organization);
    if (context) {
      req.permissionContext = context;
      role = context.role;
    }
  }
  if (role === "owner" || role === "admin") return true;
  Errors.forbidden(res, "Owner or admin role required");
  return false;
}

// ── GET /trial-balance ────────────────────────────────────────────────────
router.get("/trial-balance", async (req: AuthenticatedRequest, res: Response) => {
  if (!requireFounder(req, res)) return;
  try {
    const org = getOrganization(req);
    const asOfRaw = (req.query.asOfDate as string) ?? zoneTodayIso(org.timezone);
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(asOfRaw) ? asOfRaw : null;
    if (!asOf) {
      return Errors.badRequest(res, "asOfDate must be YYYY-MM-DD");
    }
    const tb = await generateTrialBalance(org.id, asOf);
    res.json(tb);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── GET /general-ledger.pdf ───────────────────────────────────────────────
// Synchronous render — kept for back-compat. New callers should POST the
// same path to enqueue the job onto the worker process group (below).
router.get("/general-ledger.pdf", async (req: AuthenticatedRequest, res: Response) => {
  if (!requireFounder(req, res)) return;
  try {
    const org = getOrganization(req);
    const from = (req.query.from as string) ?? `${zoneTodayIso(org.timezone).slice(0, 4)}-01-01`;
    const to = (req.query.to as string) ?? zoneTodayIso(org.timezone);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return Errors.badRequest(res, "from/to must be YYYY-MM-DD");
    }
    const pdf = await generateGeneralLedgerPdf({
      organizationId: org.id,
      organizationName: org.name,
      fromDate: from,
      toDate: to,
    });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="general-ledger-${from}-to-${to}.pdf"`,
    );
    res.send(pdf);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── POST /general-ledger.pdf — enqueue to worker ──────────────────────────
// Returns { jobId, status } immediately. Client polls
// `/api/accounting/general-ledger.pdf/job/:jobId` for completion. The
// `pdf_render` event flows through the `outbox` table and is consumed by
// the worker process group (see server/worker.ts) — keeps the customer-
// facing app machines from blocking on PDF render CPU.
router.post("/general-ledger.pdf", async (req: AuthenticatedRequest, res: Response) => {
  if (!requireFounder(req, res)) return;
  try {
    const org = getOrganization(req);
    const from = (req.body?.from as string) ?? `${zoneTodayIso(org.timezone).slice(0, 4)}-01-01`;
    const to = (req.body?.to as string) ?? zoneTodayIso(org.timezone);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return Errors.badRequest(res, "from/to must be YYYY-MM-DD");
    }
    const [row] = await db
      .insert(outbox)
      .values({
        eventType: "pdf_render",
        status: "pending",
        attempts: 0,
        payload: stampTraceContext({
          variant: "general_ledger",
          organizationId: org.id,
          organizationName: org.name,
          fromDate: from,
          toDate: to,
        }),
      })
      .returning({ id: outbox.id });
    logger.info("accounting.generalLedger.enqueued", {
      organizationId: org.id,
      jobId: row?.id,
      from,
      to,
    });
    res.status(202).json({ jobId: row?.id, status: "pending" });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── GET /general-ledger.pdf/job/:jobId — poll worker job status ───────────
router.get("/general-ledger.pdf/job/:jobId", async (req: AuthenticatedRequest, res: Response) => {
  if (!requireFounder(req, res)) return;
  try {
    const jobId = parseInt(routeParam(req.params.jobId), 10);
    if (Number.isNaN(jobId)) return Errors.badRequest(res, "jobId must be numeric");
    const [row] = await db.select().from(outbox).where(eq(outbox.id, jobId)).limit(1);
    if (!row) return Errors.notFound(res, "Job");
    if (row.eventType !== "pdf_render") {
      return Errors.notFound(res, "Job");
    }
    const org = getOrganization(req);
    if ((row.payload as any)?.organizationId !== org.id) {
      return Errors.forbidden(res, "Job belongs to a different organization");
    }
    res.json({
      jobId: row.id,
      status: row.status,
      attempts: row.attempts,
      lastErrorMessage: row.lastErrorMessage,
      sentAt: row.sentAt,
      createdAt: row.createdAt,
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── GET /qbo-export ───────────────────────────────────────────────────────
router.get("/qbo-export", async (req: AuthenticatedRequest, res: Response) => {
  if (!requireFounder(req, res)) return;
  try {
    const org = getOrganization(req);
    const from = (req.query.from as string) ?? `${zoneTodayIso(org.timezone).slice(0, 4)}-01-01`;
    const to = (req.query.to as string) ?? zoneTodayIso(org.timezone);
    const format = ((req.query.format as string) || "json").toLowerCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return Errors.badRequest(res, "from/to must be YYYY-MM-DD");
    }

    if (format === "iif") {
      const text = await exportLedgerAsIIF(org.id, from, to);
      res.setHeader("Content-Type", "text/plain");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="rangemeridian-journal-${from}-to-${to}.iif"`,
      );
      res.send(text);
      return;
    }

    const out = await exportLedgerAsQBOJournal(org.id, from, to);
    res.json(out);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── POST /1099-batch ──────────────────────────────────────────────────────
// Wave: cost — opt-in worker dispatch via `?async=1`. Without that flag we
// preserve the prior synchronous behavior (this is what the current UI
// expects and what the existing GET /1099-batch/:jobId endpoint reads).
// With `async=1`, the request enqueues a `1099_batch_generate` event onto
// the outbox table (consumed by server/worker.ts) and returns 202 + outbox
// id; clients poll the existing /1099-batch/:jobId surface via the
// resolved internal jobId once the worker writes it back.
// DEFECT-0101 — the batch is withheld until the 1099-INT direction is reviewed
// (form1099Refusal.ts). The middleware runs BEFORE the role gate so a refused
// caller learns why the form is withheld rather than a bare 403.
router.post("/1099-batch", requireQualified1099Output(), async (req: AuthenticatedRequest, res: Response) => {
  if (!(await requireOrgOwnerOrAdmin(req, res))) return;
  try {
    const org = getOrganization(req);
    const taxYear = parseInt((req.query.taxYear as string) ?? String(clock.now().getFullYear() - 1));
    if (Number.isNaN(taxYear) || taxYear < 2000 || taxYear > 2100) {
      return Errors.badRequest(res, "taxYear must be a valid 4-digit year");
    }

    // Async/worker path
    if (req.query.async === "1" || req.body?.async === true) {
      const [row] = await db
        .insert(outbox)
        .values({
          eventType: "1099_batch_generate",
          status: "pending",
          attempts: 0,
          payload: stampTraceContext({
            organizationId: org.id,
            taxYear,
            // Stamped only here, after requireQualified1099Output passed. The
            // worker refuses any 1099 payload without it, so a row enqueued
            // by another path — or before the refusal existed — produces
            // no filing artifact.
            qualifiedBy: QUALIFIED_1099_PAYLOAD_MARK,
          }),
        })
        .returning({ id: outbox.id });
      logger.info("accounting.1099Batch.enqueued", {
        organizationId: org.id,
        taxYear,
        outboxId: row?.id,
      });
      return res.status(202).json({
        outboxId: row?.id,
        status: "pending",
        message: "Batch enqueued; poll /api/accounting/1099-batch/job/:outboxId for status",
      });
    }

    const result = await generate1099Batch(org.id, taxYear);
    logger.info("accounting.1099Batch.completed", {
      organizationId: org.id,
      taxYear,
      formCount: result.formCount,
      fireBytes: result.fireFileBytes,
    });
    // DEFECT-0118 — return the artifacts the batch just built. The response
    // used to carry counts only, while /notes/tax-readiness renders download
    // lines from `recipientPdfs`, `transmittalPdfBase64` and `fireFile`: a
    // "Batch generated — N forms" card with nothing to download, and the PDFs
    // (which the job row does not store) discarded. Still behind the
    // DEFECT-0101 refusal above.
    res.json({
      jobId: result.jobId,
      status: result.status,
      formCount: result.formCount,
      totalInterestCents: result.totalInterestCents,
      fireRecordCounts: result.fireRecordCounts,
      fireFileBytes: result.fireFileBytes,
      errors: result.errors,
      recipientPdfs: result.recipientPdfs,
      transmittalPdfBase64: result.transmittalPdfBase64,
      fireFile: result.fireFile,
    });
  } catch (err) {
    if (sendTaxIdentityError(res, err)) return;
    Errors.internal(res, err);
  }
});

/**
 * Shared handler for a missing/unusable tax identity on a batch generate.
 *
 * Both the 1099-INT and 1098 batches fail the same way — a payer or payee TIN
 * is absent or a placeholder — and both need the offending orgId/noteId in the
 * body so the operator knows whose W-9 to chase. There is no `Errors.*` helper
 * for this shape (it carries entity ids, not zod issues), so it lives here as
 * one function rather than as the same raw `res.status(422)` block copied into
 * every batch route.
 *
 * Returns true when it handled the error, so callers read as:
 *   if (sendTaxIdentityError(res, err)) return;
 */
function sendTaxIdentityError(res: Response, err: unknown): boolean {
  if (!(err instanceof TaxIdentityError)) return false;
  sendErrorWithFields(res, 422, "tax_identity_missing", err.message, {
    code: err.code,
    orgId: err.orgId,
    noteId: err.noteId,
  });
  return true;
}

// ── POST /1098-batch ──────────────────────────────────────────────────────
// Mortgage-interest-RECEIVED reporting, the servicer-side twin of the
// 1099-INT batch above (Wave C, founder ruling #12(c)). A note servicer must
// issue 1098s to its borrowers; until now RangeMeridian only let a borrower pull
// their own, so the tax story was one-sided.
//
// `refusals` and `exclusions` are surfaced in the response ON PURPOSE and are
// not errors. A form is REFUSED (never approximated) when its inputs are
// incomplete — most often a missing borrower TIN — and the operator needs to
// see exactly which borrowers to chase for a W-9. An EXCLUSION is a note that
// legitimately requires no form (under the $600 threshold, no interest
// received, entity payer). A wrong tax form is worse than a missing one.
//
// `loans` is the lender's list: which forms are ready, which are missing what,
// and which the lender has already issued (services/form1098Issue.ts).
// `formPdfs` are the lender's own copies and carry full tax ids, as the
// 1099 batch's do; `loans` carries the last four digits only.
router.post("/1098-batch", async (req: AuthenticatedRequest, res: Response) => {
  if (!(await requireOrgOwnerOrAdmin(req, res))) return;
  try {
    const org = getOrganization(req);
    const taxYear = parseInt(
      (req.query.taxYear as string) ?? String(clock.now().getFullYear() - 1),
    );
    if (Number.isNaN(taxYear) || taxYear < 2000 || taxYear > 2100) {
      return Errors.badRequest(res, "taxYear must be a valid 4-digit year");
    }

    const result = await generate1098Batch(org.id, taxYear);
    logger.info("accounting.1098Batch.completed", {
      organizationId: org.id,
      taxYear,
      formCount: result.formCount,
      refusalCount: result.refusals.length,
      exclusionCount: result.exclusions.length,
      fireBytes: result.fireFileBytes,
    });
    res.json({
      taxYear,
      loans: await withIssueState(org.id, result),
      formPdfs: result.formPdfs,
      formCount: result.formCount,
      totalInterestReceivedCents: result.totalInterestReceivedCents,
      refusals: result.refusals,
      exclusions: result.exclusions,
      fireRecordCounts: result.fireRecordCounts,
      fireUnavailableReason: result.fireUnavailableReason,
      fireFileBytes: result.fireFileBytes,
    });
  } catch (err) {
    if (err instanceof TaxYearNotEndedError) return Errors.unprocessable(res, taxYearNotEndedCopy(err.taxYear));
    if (sendTaxIdentityError(res, err)) return;
    Errors.internal(res, err);
  }
});

// ── POST /1098-batch/issue ────────────────────────────────────────────────
// The lender issues the named forms. Only then can the borrower download
// their copy from the portal. All or none, and nothing is sent anywhere.
const issue1098Schema = z.object({
  taxYear: z.number().int().min(2000).max(2100),
  noteRefs: z.array(z.string().min(1).max(200)).min(1).max(5_000),
});
router.post("/1098-batch/issue", async (req: AuthenticatedRequest, res: Response) => {
  if (!(await requireOrgOwnerOrAdmin(req, res))) return;
  const parsed = issue1098Schema.safeParse(req.body);
  if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
  try {
    const org = getOrganization(req);
    const result = await issue1098Forms({
      organizationId: org.id,
      taxYear: parsed.data.taxYear,
      noteRefs: parsed.data.noteRefs,
      userId: req.user?.id ?? null,
    });
    if (!result.ok) {
      return Errors.unprocessable(
        res,
        `Nothing was issued. These loans have no form that can be issued for ${parsed.data.taxYear}: ${result.notReady.join(", ")}. Check the list again for what is missing.`,
      );
    }
    res.json({ taxYear: parsed.data.taxYear, issued: result.issued, alreadyIssued: result.alreadyIssued });
  } catch (err) {
    if (err instanceof TaxYearNotEndedError) return Errors.unprocessable(res, taxYearNotEndedCopy(err.taxYear));
    if (sendTaxIdentityError(res, err)) return;
    Errors.internal(res, err);
  }
});

// ── PUT /1098-batch/borrower-tax-id ───────────────────────────────────────
// The borrower's tax id on a loan the organization services. Stored encrypted
// on the borrower's record; the reply carries the last four digits only.
const borrowerTaxIdSchema = z
  .object({ noteId: z.number().int().positive(), taxIdType: z.enum(["SSN", "ITIN", "EIN"]), taxId: z.string() })
  .superRefine((v, ctx) => {
    if (!isValidTaxId(v.taxId, v.taxIdType)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["taxId"], message: taxIdFormatHint(v.taxIdType) });
    }
  });
router.put("/1098-batch/borrower-tax-id", async (req: AuthenticatedRequest, res: Response) => {
  if (!(await requireOrgOwnerOrAdmin(req, res))) return;
  const parsed = borrowerTaxIdSchema.safeParse(req.body);
  if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
  try {
    const org = getOrganization(req);
    const saved = await recordBorrowerTaxId({ organizationId: org.id, userId: req.user?.id ?? null, ...parsed.data });
    if (saved === "note_not_found") return Errors.notFound(res, "Note");
    if (saved === "no_borrower") {
      return Errors.unprocessable(res, "This loan has no borrower on file. Add the borrower to the loan first.");
    }
    res.json({ borrowerTaxIdMasked: saved.masked });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── GET /1099-batch/job/:outboxId — poll outbox status for async batch ───
router.get("/1099-batch/job/:outboxId", async (req: AuthenticatedRequest, res: Response) => {
  if (!(await requireOrgOwnerOrAdmin(req, res))) return;
  try {
    const outboxId = parseInt(routeParam(req.params.outboxId), 10);
    if (Number.isNaN(outboxId)) return Errors.badRequest(res, "outboxId must be numeric");
    const [row] = await db.select().from(outbox).where(eq(outbox.id, outboxId)).limit(1);
    if (!row || row.eventType !== "1099_batch_generate") return Errors.notFound(res, "Job");
    const org = getOrganization(req);
    if ((row.payload as any)?.organizationId !== org.id) {
      return Errors.forbidden(res, "Job belongs to a different organization");
    }
    res.json({
      outboxId: row.id,
      status: row.status,
      attempts: row.attempts,
      lastErrorMessage: row.lastErrorMessage,
      sentAt: row.sentAt,
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── GET /1099-batch/:jobId ────────────────────────────────────────────────
// DEFECT-0125 — the stored result of a batch is the FIRE e-file itself. A
// batch generated before the DEFECT-0101 refusal carries the inverted
// payer/recipient, so its download is withheld by the same refusal.
router.get("/1099-batch/:jobId", requireQualified1099Output(), async (req: AuthenticatedRequest, res: Response) => {
  if (!(await requireOrgOwnerOrAdmin(req, res))) return;
  try {
    const org = getOrganization(req);
    const jobId = routeParam(req.params.jobId);
    // The org id goes INTO the lookup's WHERE clause. It used to be compared
    // after the fetch here, which meant the tenancy guard lived in this
    // handler rather than in the query — a second caller could forget it. A
    // batch belonging to another org now simply does not resolve, so the
    // "not found" below is the cross-tenant answer too (and stops the jobId
    // space from being probed as an existence oracle).
    const row = await getForm1099BatchStatus(org.id, jobId);
    if (!row) return Errors.notFound(res, "Batch");
    res.json({
      jobId: row.id,
      status: row.status,
      taxYear: row.taxYear,
      formCount: row.formCount,
      totalInterestCents: row.totalInterestCents,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      errorMessage: row.errorMessage,
      result: row.resultBlob,
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── GET /investor-income — preview per-LP income for a tax year ──────────
// Read-only aggregation; surfaces what the batch generator would produce.
router.get("/investor-income", async (req: AuthenticatedRequest, res: Response) => {
  if (!(await requireOrgOwnerOrAdmin(req, res))) return;
  try {
    const org = getOrganization(req);
    const taxYear = parseInt((req.query.taxYear as string) ?? String(clock.now().getFullYear() - 1));
    if (Number.isNaN(taxYear) || taxYear < 2000 || taxYear > 2100) {
      return Errors.badRequest(res, "taxYear must be a valid 4-digit year");
    }
    const statements = await aggregateInvestorIncomeForYear(org.id, taxYear);
    const totalCents = statements.reduce((s, x) => s + x.totalInterestCents, 0);
    res.json({ taxYear, statements, totalInvestorInterestCents: totalCents });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── POST /investor-statements — generate per-LP statement PDFs ───────────
// Linnea: "RangeMeridian computes each investor's share of every payment,
// generates per-investor 1099-INTs." This is that surface — the
// downstream form-1099-vs-K-1 choice still belongs to the user's CPA
// because pool legal structure determines it.
router.post("/investor-statements", async (req: AuthenticatedRequest, res: Response) => {
  if (!(await requireOrgOwnerOrAdmin(req, res))) return;
  try {
    const org = getOrganization(req);
    const taxYear = parseInt((req.query.taxYear as string) ?? String(clock.now().getFullYear() - 1));
    if (Number.isNaN(taxYear) || taxYear < 2000 || taxYear > 2100) {
      return Errors.badRequest(res, "taxYear must be a valid 4-digit year");
    }
    const [orgRow] = await db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, org.id))
      .limit(1);
    const orgName = orgRow?.name ?? "Note Holder";

    const result = await generateInvestorStatementBatch(org.id, orgName, taxYear);
    logger.info("accounting.investorStatements.completed", {
      organizationId: org.id,
      taxYear,
      statements: result.statements.length,
      totalCents: result.totalInvestorInterestCents,
      reconciliationOk: result.reconciliation?.ok ?? null,
      variances: result.reconciliation?.variances.length ?? 0,
    });
    // Rachel: when the reconciliation gate refuses, return 422 so the UI
    // surfaces the variance and the operator can't accidentally ship a
    // misstatement. PDFs are intentionally empty on the failure path.
    if (result.reconciliation && !result.reconciliation.ok) {
      return sendErrorWithFields(res, 422, "reconciliation_failed", `Per-LP sums don't reconcile on ${result.reconciliation.variances.length} note(s). Fix splits or post missing payments, then retry.`, {
        ...result,
      });
    }
    res.json(result);
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
