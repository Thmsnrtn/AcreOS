/**
 * T272 — Bookkeeping Routes
 *
 * GET  /api/bookkeeping/annual-report         — annual interest income report
 * GET  /api/bookkeeping/1099                  — 1099-INT forms data
 * POST /api/bookkeeping/deal-pnl              — calculate deal P&L
 * GET  /api/bookkeeping/portfolio-summary     — portfolio P&L summary
 */

import { Router, type Request, type Response } from "express";
import {
  generateAnnualInterestReport,
  generate1099IntForms,
  calculateDealPnL,
  getPortfolioAnnualSummary,
  TaxIdentityError,
} from "./services/bookkeeping";
import { Errors, sendErrorWithFields } from "./utils/errors";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { requireQualified1099Output } from "./services/form1099Refusal";
import { clock } from "./utils/clock";
import { annualInterestReportContract, projectAnnualInterestReport } from "@shared/contracts";
import { validateResponse } from "./utils/contractResponse";
import { answerWriteFailure } from "./utils/writeFailure";
import { z } from "zod";

const router = Router();

/*
 * The deal P&L calculator's body (census slice 31).
 *
 * `calculateDealPnL` does not throw on bad input — it computes through it.
 * Measured before this schema, on this door: a purchase price sent as text was
 * read as zero, so the whole sale price came back as net profit, with ROI and
 * cash-on-cash zeroed and the text echoed as the price; an unparseable
 * date gave a `NaN` holding period that was then labelled "ordinary_income";
 * an unknown `dealType` was echoed as if it were one; and an `expenses` value
 * that was not a list threw a TypeError whose own text became a 400. Its
 * sibling, `POST /api/financial/deal-pnl` (census slice 5), already refused
 * such bodies, and this door now answers the same way: 400 `invalid_fields`,
 * naming the fields. Nothing is defaulted on the caller's behalf — the deal
 * type decides the tax treatment, and an omitted expense list is not an empty
 * one.
 */
const givenDate = z
  .string()
  .refine((v) => !Number.isNaN(Date.parse(v)), "Not a date")
  .transform((v) => new Date(v));
const amount = z.number().finite().nonnegative();
const dealPnLBodySchema = z
  .object({
    purchasePrice: amount,
    sellingPrice: amount,
    expenses: z.array(
      z.object({
        category: z.enum([
          "purchase",
          "back_taxes",
          "title",
          "recording",
          "improvement",
          "marketing",
          "legal",
          "carrying",
          "other",
        ]),
        description: z.string().max(500).default(""),
        amount,
        date: z.string().max(40).default(""),
      }),
    ).max(500),
    purchaseDate: givenDate,
    saleDate: givenDate,
    dealType: z.enum(["flip", "seller_finance", "wholesale"]),
    downPaymentReceived: amount.optional(),
  })
  .superRefine((v, ctx) => {
    // Zod 4 runs this even when a date field already failed its own check,
    // handing over the raw string untransformed; that field's issue is
    // already recorded, so only compare two real dates.
    if (!(v.saleDate instanceof Date) || !(v.purchaseDate instanceof Date)) return;
    if (v.saleDate.getTime() < v.purchaseDate.getTime()) {
      ctx.addIssue({ code: "custom", path: ["saleDate"], message: "A sale cannot come before the purchase" });
    }
  });


router.get("/annual-report", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const taxYear = parseInt((req.query.year as string) ?? String(clock.now().getFullYear() - 1));
    if (isNaN(taxYear)) return Errors.badRequest(res, "Invalid tax year");

    const report = await generateAnnualInterestReport(org.id, taxYear, await leadViewerForRequest(req));
    // The shared contract states the unit (dollars) of every money field the
    // bookkeeping page reads; dev/test throws on drift, prod warns and sends.
    // Projected first: the report holds borrower PII (address, email, tax-ID
    // ciphertext) that the 1099 path uses server-side and no client renders.
    res.json(
      validateResponse(
        annualInterestReportContract.responseSchema,
        projectAnnualInterestReport(report),
        "GET /api/bookkeeping/annual-report",
      ),
    );
  } catch (err) {
    Errors.internal(res, err);
  }
});

// DEFECT-0101 — withheld until the 1099-INT direction is reviewed. The
// middleware refuses with a structured 422 the page renders as a refusal card;
// the founder passes, and a ladder flag can open it per org once settled.
router.get("/1099", requireQualified1099Output(), async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const taxYear = parseInt((req.query.year as string) ?? String(clock.now().getFullYear() - 1));
    if (isNaN(taxYear)) return Errors.badRequest(res, "Invalid tax year");

    const forms = await generate1099IntForms(org.id, taxYear);

    // Phase 3 Week 14 — Activation telemetry. First successful 1099-INT
    // generation. Only fires when the form-set actually produces forms;
    // an empty result for a brand-new org is not an activation signal.
    if (Array.isArray(forms) && forms.length > 0) {
      try {
        const { recordActivationEventAsync } = await import("./services/activation");
        const userId = req.user?.id || req.user?.id || null;
        recordActivationEventAsync({
          orgId: org.id,
          userId,
          eventName: "first_1099_generated",
          eventValue: { taxYear, formCount: forms.length },
        });
      } catch { /* non-fatal */ }
    }

    res.json({ taxYear, forms });
  } catch (err) {
    if (err instanceof TaxIdentityError) {
      // 422: caller can act on this — capture the missing TIN(s) and retry.
      return sendErrorWithFields(res, 422, "tax_identity_missing", err.message, {
        code: err.code,
        orgId: err.orgId,
        noteId: err.noteId,
      });
    }
    Errors.internal(res, err);
  }
});

router.post("/deal-pnl", (req: Request, res: Response) => {
  try {
    const body = dealPnLBodySchema.parse(req.body);
    const pnl = calculateDealPnL(
      body.purchasePrice,
      body.sellingPrice,
      body.expenses,
      body.purchaseDate,
      body.saleDate,
      body.dealType,
      body.downPaymentReceived,
    );
    res.json(pnl);
  } catch (err) {
    // A schema refusal is the caller's 400 in fixed copy, naming the fields;
    // anything else is a fault in a pure calculation and answers a logged 500.
    answerWriteFailure(res, err, "deal P&L");
  }
});

router.get("/portfolio-summary", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const taxYear = parseInt((req.query.year as string) ?? String(clock.now().getFullYear() - 1));
    if (isNaN(taxYear)) return Errors.badRequest(res, "Invalid tax year");

    const summary = await getPortfolioAnnualSummary(org.id, taxYear);
    res.json(summary);
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
