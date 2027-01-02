/**
 * Fix-and-flip vertical FF-5 — bid comparison.
 *
 * Devon §2.2: "Two of my three GCs sent bids on Cherokee yesterday — $58K,
 * $71K, $63K — for the same scope. I want to put them side-by-side: line
 * by line, where does Marcus go cheaper than Tony on flooring; where does
 * Carlos pad the demolition. AcreOS has no bid-comparison surface."
 *
 *   GET    /api/rehabs/:id/bids                  — list bids w/ side-by-side
 *   POST   /api/rehabs/:id/bids                  — record a bid
 *   PATCH  /api/bids/:id                         — update
 *   POST   /api/bids/:id/accept                  — mark accepted (others rejected)
 *   DELETE /api/bids/:id                         — remove; refused while an accepted bid's amounts are on the lines
 */

import type { Express, Response } from "express";
import { z } from "zod";
import { and, eq, asc } from "drizzle-orm";
import { db, withTransaction, type PrimaryDb } from "./db";
import { bidEstimates, contractors, rehabLineItems, rehabs, REHAB_LINE_CATEGORIES } from "@shared/schema";
import { refuseRedeemableDeedSpend } from "./services/tax/landExit";
import { bidVsEstimate } from "@shared/rehab/variance";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { createUploadMiddleware, validateFileMiddleware } from "./middleware/fileUploadSecurity";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { liveRehab } from "./storage/liveRehabs";
import { assertEntityBelongsToOrg } from "./utils/orgScope";
import { formatCents } from "@shared/finance/cents";
import {
  BidEstimateUnreadableError,
  BID_ESTIMATE_UNREADABLE_COPY,
} from "./services/bidEstimateRefusal";
import { readPdf } from "./ai/paxAttachments";

/**
 * An extraction that could not read the estimate is a 422 with fixed copy and
 * its code; anything else — no AI provider, a spend or concurrency guard, a
 * provider failure — goes through Errors.internal, which answers the AI
 * operational states with their own 503/429 and a fault as a logged 500.
 * These catches used to answer EVERY throw as a 400 carrying its text,
 * including the provider's own error message.
 */
function answerExtractionFailure(res: Response, err: unknown): void {
  if (err instanceof BidEstimateUnreadableError) {
    Errors.unprocessable(res, BID_ESTIMATE_UNREADABLE_COPY[err.code], { code: err.code });
    return;
  }
  Errors.internal(res, err);
}

/** The operator's PDF could not be read as a PDF at all. */
const PDF_UNREADABLE_COPY =
  "We couldn't read this PDF. Check that it opens, or paste the estimate's text instead.";

// FW-6: PDF estimate upload — 10MB cap. PDFs only.
const pdfUpload = createUploadMiddleware({ maxSizeMB: 10, allowedTypes: ["pdf"] });
const validatePdf = validateFileMiddleware(["pdf"]);

export const bidSchema = z.object({
  contractorId: z.string().uuid(),
  totalCents: z.coerce.number().int().nonnegative(),
  submittedAt: z.string().optional(),
  validUntil: z.string().optional(),
  // Per-category breakdown — keys must be valid categories, and the record
  // is PARTIAL (FF-DEF-1): a bid names only the categories it prices, so a
  // missing key means "not bid on that category", never zero. Zod 4's
  // z.record with an enum key demands EVERY key (and missing keys coerced
  // to NaN), which 422'd every natural partial breakdown; z.partialRecord
  // is the partial form (same cure as routes-note-tape.ts). A PROVIDED
  // value must still be a valid non-negative number.
  categoryBreakdown: z.partialRecord(z.enum(REHAB_LINE_CATEGORIES), z.coerce.number().int().nonnegative()).optional(),
  notes: z.string().optional(),
});

/**
 * FF-DEF-1: a zero (or absent) category amount is "not bid on that
 * category". Zero entries are dropped before storage and before the
 * side-by-side matrix is built, so neither a partial bid nor the old
 * exhaustive 23-key workaround (zeros elsewhere) puts all-zero rows on
 * the comparison surface.
 */
export function cleanBidBreakdown(
  breakdown: Record<string, number> | null | undefined,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!breakdown) return out;
  // Keys written here come only from the closed REHAB_LINE_CATEGORIES set,
  // never from the input record: stored breakdowns are DB-read JSON, so an
  // arbitrary stored key must not propagate into the cleaned record (or the
  // comparison matrix built from it). This also keeps the write statically
  // free of remote property injection (CodeQL js/remote-property-injection).
  for (const k of REHAB_LINE_CATEGORIES) {
    const n = Number(breakdown[k]);
    if (Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}

export interface BidMatrixBid {
  id: string;
  contractorId: string | null;
  categoryBreakdown: unknown;
}

/** Side-by-side matrix over the categories at least one bid actually priced. */
export function buildBidCategoryMatrix(
  bids: readonly BidMatrixBid[],
  nameById: ReadonlyMap<string, string>,
) {
  const cleaned = bids.map((b) => cleanBidBreakdown(b.categoryBreakdown as Record<string, number>));
  const allCategories = new Set<string>();
  for (const bd of cleaned) {
    for (const k of Object.keys(bd)) allCategories.add(k);
  }
  const categories = Array.from(allCategories).sort();
  const matrix = categories.map((cat) => {
    const cellsByBid = bids.map((b, i) => ({
      bidId: b.id,
      contractorName: nameById.get(b.contractorId ?? "") ?? "Unknown",
      cents: cleaned[i][cat] ?? null,
    }));
    const valued = cellsByBid.filter((c) => c.cents !== null) as Array<{ bidId: string; contractorName: string; cents: number }>;
    const minCells = valued.length > 0 ? Math.min(...valued.map((c) => c.cents)) : null;
    const maxCells = valued.length > 0 ? Math.max(...valued.map((c) => c.cents)) : null;
    return {
      category: cat,
      cells: cellsByBid,
      minCents: minCells,
      maxCents: maxCells,
      spreadCents: minCells !== null && maxCells !== null ? maxCells - minCells : null,
    };
  });
  return { categories, matrix };
}

const updateSchema = bidSchema.partial();

const applyToLinesSchema = z.object({
  categories: z.array(z.enum(REHAB_LINE_CATEGORIES)).min(1).max(REHAB_LINE_CATEGORIES.length),
  /** Required to overwrite a committed amount the operator already entered on a line. */
  replaceCommitted: z.boolean().default(false),
});

type Bid = typeof bidEstimates.$inferSelect;

/**
 * Change a bid while nobody else changes a bid on the same project. Accepting,
 * applying, editing and removing each look at the project's other bids or its
 * lines and then write, so two at the same moment could leave an amount
 * committed with no bid behind it. The project's row is what they queue on; the
 * bid is read again once it is held. Null when the bid isn't there.
 */
async function withBid<T>(orgId: number, bidId: string, work: (tx: PrimaryDb, bid: Bid) => Promise<T>): Promise<T | null> {
  return withTransaction(async (tx) => {
    const mine = and(eq(bidEstimates.id, bidId), eq(bidEstimates.organizationId, orgId));
    const [found] = await tx.select({ rehabId: bidEstimates.rehabId }).from(bidEstimates).where(mine);
    if (!found) return null;
    const [project] = await tx.select({ id: rehabs.id }).from(rehabs)
      .where(and(eq(rehabs.id, found.rehabId), eq(rehabs.organizationId, orgId), liveRehab())).for("update");
    if (!project) return null;
    const [bid] = await tx.select().from(bidEstimates).where(mine);
    return bid ? work(tx, bid) : null;
  });
}

/** The lines whose committed amount is this bid's amount for that category: the bid is what stands behind them. */
async function linesBehind(tx: PrimaryDb, orgId: number, bid: Bid) {
  const breakdown = cleanBidBreakdown(bid.categoryBreakdown);
  const lines = await tx.select({ category: rehabLineItems.category, committedCents: rehabLineItems.committedCents })
    .from(rehabLineItems)
    .where(and(eq(rehabLineItems.rehabId, bid.rehabId), eq(rehabLineItems.organizationId, orgId)));
  return lines.filter((l) => l.committedCents > 0 && l.committedCents === breakdown[l.category]);
}

/**
 * Committed amounts that are another bid's, not the accepted one's. Accepting a
 * bid writes nothing to the lines, so after a change of contractor they still
 * hold the amounts of the one before until the new bid is applied.
 */
function committedFromOtherBids(
  bids: ReadonlyArray<Pick<Bid, "id" | "contractorId" | "isAccepted" | "categoryBreakdown">>,
  lines: ReadonlyArray<{ id: string; category: string; committedCents: number }>,
  nameById: ReadonlyMap<string, string>,
) {
  const accepted = bids.find((b) => b.isAccepted);
  if (!accepted) return [];
  const amountIn = (b: (typeof bids)[number], category: string): number | undefined => cleanBidBreakdown(b.categoryBreakdown)[category];
  return lines.flatMap((l) => {
    const acceptedCents = amountIn(accepted, l.category) ?? null;
    if (l.committedCents <= 0 || l.committedCents === acceptedCents) return [];
    const source = bids.find((b) => amountIn(b, l.category) === l.committedCents);
    return source
      ? [{ lineId: l.id, category: l.category, committedCents: l.committedCents, acceptedCents, contractorName: nameById.get(source.contractorId ?? "") ?? "Unknown" }]
      : [];
  });
}

const committedList = (lines: ReadonlyArray<{ category: string; committedCents: number }>): string =>
  lines.map((l) => `${l.category.replace(/_/g, " ")} ${formatCents(l.committedCents)}`).join(", ");

export function registerBidEstimateRoutes(app: Express): void {
  // List bids for a rehab — includes side-by-side category matrix.
  app.get("/api/rehabs/:id/bids", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const rehabId = routeParam(req.params.id);

      const bids = await db.select()
        .from(bidEstimates)
        .where(and(eq(bidEstimates.rehabId, rehabId), eq(bidEstimates.organizationId, orgId)))
        .orderBy(asc(bidEstimates.totalCents));

      // Pull contractor names.
      const contractorIds = Array.from(new Set(bids.map((b) => b.contractorId).filter(Boolean)));
      const contractorRows = contractorIds.length > 0
        ? await db.select({ id: contractors.id, name: contractors.name, businessName: contractors.businessName })
            .from(contractors)
            .where(eq(contractors.organizationId, orgId))
        : [];
      const nameById = new Map(contractorRows.map((c) => [c.id, c.businessName ?? c.name]));

      // Side-by-side: union of the categories bids actually priced (zero /
      // absent = not bid, FF-DEF-1), then per-category cents per bid plus
      // per-category min/max + delta to the cheapest bid.
      const { categories, matrix } = buildBidCategoryMatrix(bids, nameById);

      // Each bid's category amounts beside this project's own estimate for the
      // category — arithmetic, not a verdict on the contractor (Leg 2 §4.5).
      const lines = await db
        .select({ id: rehabLineItems.id, category: rehabLineItems.category, scope: rehabLineItems.scope, budgetCents: rehabLineItems.budgetCents, committedCents: rehabLineItems.committedCents, spentCents: rehabLineItems.spentCents })
        .from(rehabLineItems)
        .where(and(eq(rehabLineItems.rehabId, rehabId), eq(rehabLineItems.organizationId, orgId)));
      const estimateLines = lines.map((l) => ({ ...l, id: String(l.id) }));

      return res.json({
        bids: bids.map((b) => ({
          ...b,
          contractorName: nameById.get(b.contractorId ?? "") ?? "Unknown",
          vsEstimate: bidVsEstimate(cleanBidBreakdown(b.categoryBreakdown as Record<string, number>), estimateLines),
        })),
        committedFromOtherBids: committedFromOtherBids(bids, estimateLines, nameById),
        categories,
        matrix,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Create.
  app.post("/api/rehabs/:id/bids", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const rehabId = routeParam(req.params.id);
      const parsed = bidSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      if (!(await assertEntityBelongsToOrg("rehab", rehabId, orgId))) return Errors.notFound(res, "Rehab");
      if (!(await assertEntityBelongsToOrg("contractor", parsed.data.contractorId, orgId))) return Errors.notFound(res, "Contractor");

      // If categoryBreakdown supplied, total should equal sum of breakdown.
      // Don't enforce — operator may add line items not in our enum yet.
      const [created] = await db.insert(bidEstimates).values({
        organizationId: orgId,
        rehabId,
        contractorId: parsed.data.contractorId,
        totalCents: parsed.data.totalCents,
        submittedAt: parsed.data.submittedAt ?? null,
        validUntil: parsed.data.validUntil ?? null,
        categoryBreakdown: cleanBidBreakdown(parsed.data.categoryBreakdown),
        notes: parsed.data.notes ?? null,
      }).returning();

      logger.info("[FF-5] bid recorded", { orgId, userId, rehabId, bidId: created.id, total: parsed.data.totalCents });
      return res.status(201).json({ bid: created });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Update.
  app.patch("/api/bids/:id", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      if (parsed.data.contractorId && !(await assertEntityBelongsToOrg("contractor", parsed.data.contractorId, orgId))) {
        return Errors.notFound(res, "Contractor");
      }

      const updates: Record<string, unknown> = { updatedAt: clock.now() };
      for (const k of Object.keys(parsed.data) as Array<keyof typeof parsed.data>) {
        if (parsed.data[k] !== undefined) updates[k] = parsed.data[k];
      }
      if (updates.categoryBreakdown !== undefined) {
        updates.categoryBreakdown = cleanBidBreakdown(updates.categoryBreakdown as Record<string, number>);
      }
      const outcome = await withBid(orgId, routeParam(req.params.id), async (tx, bid) => {
        // Changing an amount the lines were committed from would leave them with
        // nothing behind them, and let the bid be removed as if it were unused.
        const next = updates.categoryBreakdown as Record<string, number> | undefined;
        if (bid.isAccepted && next) {
          const used = (await linesBehind(tx, orgId, bid)).filter((l) => next[l.category] !== l.committedCents);
          if (used.length > 0) return { kind: "in_use" as const, used };
        }
        const [updated] = await tx.update(bidEstimates).set(updates)
          .where(and(eq(bidEstimates.id, bid.id), eq(bidEstimates.organizationId, orgId)))
          .returning();
        return { kind: "updated" as const, bid: updated };
      });
      if (!outcome) return Errors.notFound(res, "Bid");
      if (outcome.kind === "in_use") {
        return Errors.conflict(
          res,
          `You accepted this bid and its amounts are committed on your line items (${committedList(outcome.used)}). Change those committed amounts first, then correct the bid.`,
        );
      }
      return res.json({ bid: outcome.bid });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Accept — flips this bid to accepted, marks all others on the same rehab rejected.
  app.post("/api/bids/:id/accept", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const id = await withBid(orgId, routeParam(req.params.id), async (tx, bid) => {
        await tx.update(bidEstimates).set({ isAccepted: false, rejectedAt: clock.now(), updatedAt: clock.now() })
          .where(and(
            eq(bidEstimates.organizationId, orgId),
            eq(bidEstimates.rehabId, bid.rehabId),
          ));
        await tx.update(bidEstimates).set({ isAccepted: true, rejectedAt: null, updatedAt: clock.now() })
          .where(and(eq(bidEstimates.id, bid.id), eq(bidEstimates.organizationId, orgId)));
        return bid.id;
      });
      if (!id) return Errors.notFound(res, "Bid");

      logger.info("[FF-5] bid accepted", { orgId, userId, bidId: id });
      return res.json({ accepted: true, id });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Apply an ACCEPTED bid's category amounts to the project's lines as their
  // committed figure (fix-and-flip package, Leg 2 §4.1). An explicit act the
  // operator confirms per category — accepting a bid writes nothing to the
  // lines. A category maps only when exactly one line on the project carries
  // it; otherwise the whole request is refused, naming the categories, so a
  // partial copy never lands. Estimates are not touched (they may be locked);
  // committed stays the operator's to change afterwards.
  app.post("/api/bids/:id/apply-to-lines", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = applyToLinesSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const bidId = routeParam(req.params.id);
      // Committing contractor amounts is rehab spend on the parcel (V-Tax-1 T4b).
      const [owner] = await db.select({ propertyId: rehabs.propertyId }).from(bidEstimates)
        .innerJoin(rehabs, and(eq(rehabs.id, bidEstimates.rehabId), eq(rehabs.organizationId, orgId)))
        .where(and(eq(bidEstimates.id, bidId), eq(bidEstimates.organizationId, orgId), liveRehab()));
      if (!owner) return Errors.notFound(res, "Bid");
      if (!(await refuseRedeemableDeedSpend(res, orgId, owner.propertyId, "Committing a bid to rehab lines"))) return;

      const outcome = await withBid(orgId, bidId, async (tx, bid) => {
        if (!bid.isAccepted) return { kind: "not_accepted" as const };
        const breakdown = cleanBidBreakdown(bid.categoryBreakdown);
        const lines = await tx.select({ id: rehabLineItems.id, category: rehabLineItems.category, committedCents: rehabLineItems.committedCents })
          .from(rehabLineItems)
          .where(and(eq(rehabLineItems.rehabId, bid.rehabId), eq(rehabLineItems.organizationId, orgId)));

        const plan: Array<{ lineId: string; category: string; committedCents: number }> = [];
        const refused: Array<{ category: string; reason: string }> = [];
        for (const category of parsed.data.categories) {
          const amount = breakdown[category];
          const matches = lines.filter((l) => l.category === category);
          if (typeof amount !== "number") refused.push({ category, reason: "This bid has no amount for this category." });
          else if (matches.length === 0) refused.push({ category, reason: "The project has no line in this category." });
          else if (matches.length > 1) refused.push({ category, reason: `The project has ${matches.length} lines in this category — enter the committed amount on each line yourself.` });
          else if (!parsed.data.replaceCommitted && Number(matches[0].committedCents) > 0 && Number(matches[0].committedCents) !== Math.round(amount)) {
            refused.push({ category, reason: `The line already has $${Math.round(Number(matches[0].committedCents) / 100).toLocaleString("en-US")} committed — choose to replace it if this bid supersedes it.` });
          } else plan.push({ lineId: String(matches[0].id), category, committedCents: Math.round(amount) });
        }
        if (refused.length > 0) return { kind: "refused" as const, refused };
        for (const p of plan) {
          await tx.update(rehabLineItems).set({ committedCents: p.committedCents, updatedAt: clock.now() })
            .where(and(eq(rehabLineItems.id, p.lineId), eq(rehabLineItems.organizationId, orgId)));
        }
        return { kind: "applied" as const, plan };
      });
      if (!outcome) return Errors.notFound(res, "Bid");
      if (outcome.kind === "not_accepted") {
        return Errors.badRequest(res, "Only an accepted bid can set what is committed. Accept this bid first.");
      }
      if (outcome.kind === "refused") {
        const { refused } = outcome;
        return Errors.badRequest(res, `Nothing was applied. ${refused.map((r) => `${r.category}: ${r.reason}`).join(" ")}`, { refused });
      }
      const { plan } = outcome;
      logger.info("[FF-5] accepted bid applied to lines as committed", { orgId, bidId, lines: plan.length });
      return res.json({ applied: plan });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // CT-3: LLM extract a contractor estimate text → bid shape (preview only;
  // operator confirms before persistence). Devon §2.2: "drop three contractor
  // PDFs into a job, LLM-extract line items, normalize to your scope template,
  // show a side-by-side."
  app.post("/api/rehabs/:id/bids/extract", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const rawText = typeof req.body?.text === "string" ? req.body.text : null;
      if (!rawText || rawText.trim().length < 30) {
        return Errors.badRequest(res, "Estimate text is required (paste at least 30 chars from the PDF/email).");
      }
      const { extractBidEstimate } = await import("./services/bidEstimateExtractor");
      try {
        const extracted = await extractBidEstimate(rawText, orgId);
        logger.info("[FF-5/CT-3] bid extracted", {
          orgId, userId, rehabId: routeParam(req.params.id),
          totalCents: extracted.totalCents,
          confidence: extracted.confidence,
          warningCount: extracted.warnings.length,
        });
        return res.json({ extracted });
      } catch (err) {
        return answerExtractionFailure(res, err);
      }
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // FW-6: PDF estimate upload — extracts text from the PDF, then pipes
  // through the existing extractBidEstimate() LLM extractor.
  app.post(
    "/api/rehabs/:id/bids/extract-pdf",
    isAuthenticated,
    getOrCreateOrg,
    pdfUpload.single("pdf"),
    validatePdf,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const userId = getUserId(req);
        const file = req.file;
        if (!file) return Errors.badRequest(res, "No PDF uploaded.");

        // The module loads sit OUTSIDE the parse's try: failing to load one is
        // a fault of ours (a 500), not a problem with the operator's file.
        await import("pdf-parse");
        let pdfText: string;
        let unread: string;
        try {
          ({ text: pdfText, unread } = await readPdf(file.buffer));
        } catch (err) {
          // The file is not a PDF the parser can read. The parser's own text
          // is logged, not returned.
          logger.warn("[FF-5/FW-6] PDF parse failed", { orgId, err: String(err) });
          return Errors.badRequest(res, PDF_UNREADABLE_COPY, { code: "pdf_unreadable" });
        }

        if (pdfText.length < 30) {
          return Errors.badRequest(res, "Couldn't extract usable text from the PDF (got " + pdfText.length + " chars). Is it a scanned image? OCR support is on the roadmap.");
        }

        const { extractBidEstimate } = await import("./services/bidEstimateExtractor");
        try {
          const extracted = await extractBidEstimate(pdfText, orgId);
          // A total worked out from part of a long PDF must say so.
          if (unread) extracted.warnings.push(`Long PDF: ${unread.replace(/^\s*\[\.{3}|\.{3}\]$/g, "")}. Check the total against the rest.`);
          logger.info("[FF-5/FW-6] bid extracted from PDF", {
            orgId, userId, rehabId: routeParam(req.params.id),
            filename: file.originalname,
            pdfChars: pdfText.length,
            totalCents: extracted.totalCents,
            confidence: extracted.confidence,
            warningCount: extracted.warnings.length,
          });
          return res.json({
            extracted,
            sourceText: pdfText.slice(0, 500),  // preview the parsed text so the UI can show "we read this"
            sourceCharCount: pdfText.length,
            filename: file.originalname,
          });
        } catch (err) {
          return answerExtractionFailure(res, err);
        }
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.delete("/api/bids/:id", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const outcome = await withBid(orgId, routeParam(req.params.id), async (tx, bid) => {
        if (bid.isAccepted) {
          // An accepted bid is in use once its amounts are what the lines say
          // is committed: removing it would leave those with nothing behind them.
          const used = await linesBehind(tx, orgId, bid);
          if (used.length > 0) return { kind: "in_use" as const, used };
          // Accepting it is what marked the others rejected, so they open up again.
          await tx.update(bidEstimates).set({ rejectedAt: null, updatedAt: clock.now() })
            .where(and(eq(bidEstimates.rehabId, bid.rehabId), eq(bidEstimates.organizationId, orgId)));
        }
        await tx.delete(bidEstimates).where(and(eq(bidEstimates.id, bid.id), eq(bidEstimates.organizationId, orgId)));
        return { kind: "deleted" as const, id: bid.id };
      });
      if (!outcome) return Errors.notFound(res, "Bid");
      if (outcome.kind === "in_use") {
        return Errors.conflict(
          res,
          `You accepted this bid and its amounts are committed on your line items (${committedList(outcome.used)}). Change those committed amounts first, then remove the bid.`,
        );
      }
      return res.json({ deleted: true, id: outcome.id });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });
}
