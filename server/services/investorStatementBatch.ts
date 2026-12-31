/**
 * Per-investor income statement batch generator.
 *
 * Linnea: "When three investors share a note 50/30/20, AcreOS computes
 * each investor's share of every payment, generates per-investor
 * 1099-INTs, and produces a per-investor basis schedule. Without this,
 * pool tracking lives in Excel forever."
 *
 * Note on the form choice: pool structure (multi-member LLC vs.
 * partnership-with-pass-through) determines whether the holder issues
 * 1099-INTs or K-1s to its LPs. We don't presume; the per-investor
 * statement here is shaped like a 1099-INT (interest income summary)
 * but labeled "Investor Statement" so the user / their CPA decides
 * the filing form. Both starting points carry the same numeric
 * content.
 *
 * Which payments a share counts:
 *   A share counts the payments dated from its first day to its last, both
 *   included, by `note_payments.payment_date`, the date the year total uses.
 *   A returned payment is a negative row with a date of its own. It is taken
 *   back from whoever had a share on the day of the payment it returns, in the
 *   year the return is dated, which is when the year total drops too. Read by
 *   its own date it would leave a departed investor with interest that bounced
 *   and charge it to whoever came after.
 *
 * Rounding:
 *   Each share is worked out once, on the interest in its dates, and the
 *   fraction of a cent is dropped, not rounded up. So the shares of any set of
 *   payments never add to more than those payments, and equal percentages over
 *   the same dates get equal amounts. The dropped fractions stay with the
 *   organization: under one cent for each share, each year.
 *
 * One statement per investor (email, or name without one), one line per share.
 */

import { jsPDF } from "jspdf";
import { and, asc, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db";
import { acquiredNotes, notePayments, noteOwnershipSplits } from "@shared/schema";
import { NO_START_DATE, WHOLE_NOTE_BPS, shareCoversDay, shareDates, shareDay } from "@shared/notes/investorShares";
import { logger } from "../utils/logger";

interface PerNoteLine {
  noteId: string;
  noteNumber: string;
  payerName: string;
  /** All the interest the note was paid in the year. */
  noteYearInterestCents: number;
  /** The part of it paid in this share's dates: what the percentage is of. */
  datedInterestCents: number;
  percentageBps: number;
  /** Null: no start date is recorded, so it counts from the first payment. */
  effectiveFrom: string | null;
  effectiveTo: string | null;
  investorShareCents: number;
}

interface InvestorStatement {
  investorName: string;
  investorEmail: string | null;
  totalInterestCents: number;
  perNote: PerNoteLine[];
}

export interface InvestorStatementBatchResult {
  taxYear: number;
  statements: InvestorStatement[];
  totalInvestorInterestCents: number;
  pdfs: Array<{ investorName: string; pdfBase64: string; totalCents: number }>;
  // Set when reconciliation passes; null otherwise. Callers should
  // only ship statements when this is present and `variances` is empty.
  reconciliation?: InvestorStatementReconciliation | null;
}

// ── Reconciliation gate (Rachel) ──────────────────────────────────────────
// Rachel: "Statements that don't reconcile to the underlying ledger are
// statements I have to chase down in February. Refuse to email anything
// when the per-LP sum diverges from what was actually paid to me. Rare
// functionality; harden it." See `reconcileInvestorStatements` below.
// ──────────────────────────────────────────────────────────────────────────
export interface ReconciliationVariance {
  noteId: string;
  noteNumber: string;
  payerName: string;
  /** Whose lines don't tie. Null when it is all the shares together. */
  investorName: string | null;
  notePaymentsInterestCents: number;   // the note's interest in the year
  expectedLpInterestCents: number;     // from the payments, each at the shares running on its day
  actualLpInterestCents: number;       // what the statement lines say
  varianceCents: number;               // actual - expected (signed)
  reason: string;
}

export interface InvestorStatementReconciliation {
  ok: boolean;
  toleranceCents: number;
  variances: ReconciliationVariance[];
  checkedNotes: number;
}

/** Email when there is one, else the name: one statement each. */
const investorKey = (i: { investorEmail: string | null; investorName: string }): string => i.investorEmail || i.investorName;

/** A percentage of some cents with the fraction dropped (see Rounding above). */
const shareOf = (cents: number, bps: number): number => Math.trunc((cents * bps) / WHOLE_NOTE_BPS);

/** Each of the year's payments, with the day that decides whose it was. */
function yearPayments(orgId: number, taxYear: number) {
  const returned = alias(notePayments, "returned_payment");
  return db
    .select({
      noteId: notePayments.noteId,
      interestCents: notePayments.interestCents,
      shareDay: sql<string>`COALESCE(${returned.paymentDate}, ${notePayments.paymentDate})`.as("share_day"),
    })
    .from(notePayments)
    .leftJoin(
      returned,
      and(
        eq(notePayments.paymentType, "nsf_reversal"),
        // Cast: production has one of these as uuid and the other as varchar.
        sql`${returned.id}::text = ${notePayments.originalPaymentId}::text`,
        eq(returned.noteId, notePayments.noteId),
        eq(returned.organizationId, orgId),
      ),
    )
    .where(
      and(
        eq(notePayments.organizationId, orgId),
        gte(notePayments.paymentDate, `${taxYear}-01-01`),
        lte(notePayments.paymentDate, `${taxYear}-12-31`),
      ),
    );
}

/**
 * Compute per-investor splits for an org / year. Returns one row per
 * investor (keyed by email when present, falling back to name) with a line
 * for each of their shares.
 */
export async function aggregateInvestorIncomeForYear(
  orgId: number,
  taxYear: number,
): Promise<InvestorStatement[]> {
  // The year's interest is summed PER NOTE in a subquery and joined once. It
  // used to be a window SUM over a join of splits x payments, so a note with k
  // split rows counted every payment k times and each investor's income was
  // overstated k-fold (G11: 3 splits, 3x the interest).
  const yearTotal = yearPayments(orgId, taxYear).as("year_total");
  const yearInterest = db
    .select({
      noteId: yearTotal.noteId,
      interestCents: sql<number>`SUM(${yearTotal.interestCents})::bigint`.as("year_interest_cents"),
    })
    .from(yearTotal)
    .groupBy(yearTotal.noteId)
    .as("year_interest");

  // Grouped by the share's own id, so a payment is counted once for each share
  // it falls inside, and two shares alike in every column are still two.
  const payment = yearPayments(orgId, taxYear).as("payment");
  const rows = await db
    .select({
      investorName: noteOwnershipSplits.investorName,
      investorEmail: noteOwnershipSplits.investorEmail,
      percentageBps: noteOwnershipSplits.percentageBps,
      effectiveFrom: noteOwnershipSplits.effectiveFrom,
      effectiveTo: noteOwnershipSplits.effectiveTo,
      noteId: acquiredNotes.id,
      noteNumber: acquiredNotes.noteNumber,
      payerName: acquiredNotes.payerName,
      noteYearInterestCents: yearInterest.interestCents,
      datedInterestCents: sql<number>`SUM(${payment.interestCents})::bigint`,
    })
    .from(noteOwnershipSplits)
    .innerJoin(acquiredNotes, and(eq(acquiredNotes.id, noteOwnershipSplits.noteId), eq(acquiredNotes.organizationId, orgId)))
    .innerJoin(yearInterest, eq(yearInterest.noteId, acquiredNotes.id))
    .innerJoin(
      payment,
      and(
        eq(payment.noteId, noteOwnershipSplits.noteId),
        or(isNull(noteOwnershipSplits.effectiveFrom), lte(noteOwnershipSplits.effectiveFrom, payment.shareDay)),
        or(isNull(noteOwnershipSplits.effectiveTo), gte(noteOwnershipSplits.effectiveTo, payment.shareDay)),
      ),
    )
    // The org's own slice gets no statement.
    .where(and(eq(noteOwnershipSplits.organizationId, orgId), eq(noteOwnershipSplits.role, "lp")))
    .groupBy(noteOwnershipSplits.id, acquiredNotes.id, yearInterest.interestCents)
    .orderBy(asc(acquiredNotes.noteNumber), sql`${noteOwnershipSplits.effectiveFrom} NULLS FIRST`, asc(noteOwnershipSplits.id));

  const byInvestor = new Map<string, InvestorStatement>();
  for (const r of rows) {
    const datedInterestCents = Number(r.datedInterestCents);
    const investorShareCents = shareOf(datedInterestCents, r.percentageBps);
    if (investorShareCents === 0) continue;

    const key = investorKey(r);
    let stmt = byInvestor.get(key);
    if (!stmt) {
      stmt = { investorName: r.investorName, investorEmail: r.investorEmail, totalInterestCents: 0, perNote: [] };
      byInvestor.set(key, stmt);
    }
    stmt.totalInterestCents += investorShareCents;
    stmt.perNote.push({
      noteId: r.noteId,
      noteNumber: r.noteNumber,
      payerName: r.payerName,
      noteYearInterestCents: Number(r.noteYearInterestCents),
      datedInterestCents,
      percentageBps: r.percentageBps,
      effectiveFrom: r.effectiveFrom,
      effectiveTo: r.effectiveTo,
      investorShareCents,
    });
  }

  return Array.from(byInvestor.values()).sort((a, b) => b.totalInterestCents - a.totalInterestCents);
}

function fmtUsd(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

function fmtPct(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

/**
 * Render a one-page statement PDF for a single investor. Same render
 * pattern as services/form1099Batch.ts and services/noteAssignmentPdf.ts
 * (jsPDF, base64 output).
 */
export function renderInvestorStatementPdf(
  taxYear: number,
  orgName: string,
  statement: InvestorStatement,
): { pdfBase64: string; bytes: number } {
  const doc = new jsPDF({ unit: "pt", format: "letter" });

  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text(`${taxYear} INVESTOR STATEMENT — INTEREST INCOME`, 306, 60, { align: "center" });

  doc.setFont("helvetica", "italic");
  doc.setFontSize(9);
  doc.text(
    "Per-investor share of interest income for tax year. Use this with your CPA",
    306, 78, { align: "center" },
  );
  doc.text(
    "to file the appropriate form (1099-INT or K-1 depending on pool structure).",
    306, 92, { align: "center" },
  );

  let y = 120;
  const left = 60;
  const lineHeight = 14;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.text("ISSUED BY", left, y); y += lineHeight;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.text(orgName, left, y); y += lineHeight + 8;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.text("ISSUED TO", left, y); y += lineHeight;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.text(statement.investorName, left, y); y += lineHeight;
  if (statement.investorEmail) {
    doc.text(statement.investorEmail, left, y);
    y += lineHeight;
  }
  y += 16;

  // Big total
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.text(`Total interest income (Tax Year ${taxYear})`, left, y); y += 24;
  doc.setFontSize(20);
  doc.text(fmtUsd(statement.totalInterestCents), left, y);
  y += 30;

  // Per-note breakdown
  doc.setFontSize(11);
  doc.text("Per-note breakdown", left, y); y += lineHeight + 4;

  const right = left + 510;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.text("Note", left, y);
  doc.text("Borrower", left + 90, y);
  doc.text("Dates of your share", left + 185, y);
  doc.text("Interest in those dates", left + 405, y, { align: "right" });
  doc.text("Share", left + 445, y, { align: "right" });
  doc.text("Your interest", right, y, { align: "right" });
  y += lineHeight;
  doc.line(left, y - 10, right, y - 10);
  y += 2;

  doc.setFont("helvetica", "normal");
  for (const line of statement.perNote) {
    // The number in full: cut short, two notes can read the same.
    const noteNumber: string[] = doc.splitTextToSize(line.noteNumber, 86);
    doc.text(noteNumber, left, y);
    doc.text(line.payerName.length > 18 ? line.payerName.slice(0, 18) + "…" : line.payerName, left + 90, y);
    doc.text(shareDates(line), left + 185, y);
    doc.text(fmtUsd(line.datedInterestCents), left + 405, y, { align: "right" });
    doc.text(fmtPct(line.percentageBps), left + 445, y, { align: "right" });
    doc.text(fmtUsd(line.investorShareCents), right, y, { align: "right" });
    y += lineHeight * noteNumber.length;
    if (!line.effectiveFrom) {
      doc.setFont("helvetica", "italic");
      doc.text(NO_START_DATE, left + 90, y);
      doc.setFont("helvetica", "normal");
      y += lineHeight;
    }
    if (y > 700) {
      doc.addPage();
      y = 60;
    }
  }

  y += 12;
  doc.setFont("helvetica", "italic");
  doc.setFontSize(8);
  for (const text of [
    "Each share counts the payments dated from its first day to its last, both included. Fractions of a cent are dropped.",
    ...(statement.perNote.some((l) => l.datedInterestCents < 0)
      ? ["An amount below zero is a payment from an earlier year that was returned this year."]
      : []),
    "This statement reflects per-payment ledger data as of the issue date. Verify with your CPA before filing.",
  ]) {
    doc.text(text, left, y);
    y += 11;
  }

  const buffer: ArrayBuffer = doc.output("arraybuffer");
  const bytes = buffer.byteLength;
  const pdfBase64 = Buffer.from(buffer).toString("base64");
  return { pdfBase64, bytes };
}

/**
 * Reconciliation: what each investor is owed on each note, worked out from the
 * other end. The statements ask each share which payments fall inside it; this
 * walks the payments and asks whose each one was on its day. The two meet at
 * the figure for the dates, so a share counted for the whole year, a payment
 * given to the wrong investor and an investor left out all fail. (Both read the
 * year's payments through `yearPayments`: whose day a returned payment belongs
 * to is one rule.) Anything past the dropped fractions of a cent and we refuse
 * to emit PDFs.
 *
 * Rachel: "If the LP statement doesn't tie to what was actually applied to
 * that note, I'm shipping a misstatement. Bigger funds get sued for that."
 */
export async function reconcileInvestorStatements(
  orgId: number,
  taxYear: number,
  statements: InvestorStatement[],
): Promise<InvestorStatementReconciliation> {
  const shares = await db
    .select({
      noteId: noteOwnershipSplits.noteId,
      investorName: noteOwnershipSplits.investorName,
      investorEmail: noteOwnershipSplits.investorEmail,
      percentageBps: noteOwnershipSplits.percentageBps,
      effectiveFrom: noteOwnershipSplits.effectiveFrom,
      effectiveTo: noteOwnershipSplits.effectiveTo,
      noteNumber: acquiredNotes.noteNumber,
      payerName: acquiredNotes.payerName,
    })
    .from(noteOwnershipSplits)
    .innerJoin(acquiredNotes, and(eq(acquiredNotes.id, noteOwnershipSplits.noteId), eq(acquiredNotes.organizationId, orgId)))
    .where(and(eq(noteOwnershipSplits.organizationId, orgId), eq(noteOwnershipSplits.role, "lp")));

  // One entry per investor per note, from either side: a line on a statement
  // for a share that has since gone is a variance, not something to skip.
  interface Tie {
    noteId: string; noteNumber: string; payerName: string; investorName: string;
    owedBpsCents: number; actual: number; lines: number;
  }
  const ties = new Map<string, Tie>();
  const tie = (
    note: { noteId: string; noteNumber: string; payerName: string },
    investor: { investorName: string; investorEmail: string | null },
  ): Tie => {
    const key = JSON.stringify([note.noteId, investorKey(investor)]);
    let t = ties.get(key);
    if (!t) {
      const { noteId, noteNumber, payerName } = note;
      t = { noteId, noteNumber, payerName, investorName: investor.investorName, owedBpsCents: 0, actual: 0, lines: 0 };
      ties.set(key, t);
    }
    return t;
  };

  const sharesByNote = new Map<string, typeof shares>();
  for (const share of shares) {
    tie(share, share).lines += 1;
    sharesByNote.set(share.noteId, [...(sharesByNote.get(share.noteId) ?? []), share]);
  }
  for (const stmt of statements) {
    for (const line of stmt.perNote) tie(line, stmt).actual += line.investorShareCents;
  }
  if (ties.size === 0) return { ok: true, toleranceCents: 0, variances: [], checkedNotes: 0 };

  const variances: ReconciliationVariance[] = [];
  const noteInterest = new Map<string, number>();
  const overAllocated = new Set<string>();
  for (const p of await yearPayments(orgId, taxYear)) {
    const interest = Number(p.interestCents);
    noteInterest.set(p.noteId, (noteInterest.get(p.noteId) ?? 0) + interest);
    let bps = 0;
    for (const share of sharesByNote.get(p.noteId) ?? []) {
      if (!shareCoversDay(share, p.shareDay)) continue;
      bps += share.percentageBps;
      tie(share, share).owedBpsCents += interest * share.percentageBps;
    }
    if (bps > WHOLE_NOTE_BPS && interest !== 0 && !overAllocated.has(p.noteId)) {
      overAllocated.add(p.noteId);
      const [{ noteNumber, payerName }] = sharesByNote.get(p.noteId)!;
      const actual = shareOf(interest, bps);
      variances.push({
        noteId: p.noteId,
        noteNumber,
        payerName,
        investorName: null,
        notePaymentsInterestCents: interest,
        expectedLpInterestCents: interest,
        actualLpInterestCents: actual,
        varianceCents: actual - interest,
        reason: `The shares add to ${fmtPct(bps)} of the payment on ${shareDay(p.shareDay)}`,
      });
    }
  }

  let toleranceCents = 0;
  for (const t of ties.values()) {
    // Each share drops less than a cent, so an investor with n shares on a
    // note may be short by less than n cents, and never over.
    toleranceCents = Math.max(toleranceCents, t.lines);
    const expected = t.owedBpsCents / WHOLE_NOTE_BPS;
    if (t.lines > 0 && Math.abs(t.actual - expected) < t.lines) continue;
    if (t.lines === 0 && t.actual === 0) continue;
    const expectedLpInterestCents = Math.trunc(expected);
    variances.push({
      noteId: t.noteId,
      noteNumber: t.noteNumber,
      payerName: t.payerName,
      investorName: t.investorName,
      notePaymentsInterestCents: noteInterest.get(t.noteId) ?? 0,
      expectedLpInterestCents,
      actualLpInterestCents: t.actual,
      varianceCents: t.actual - expectedLpInterestCents,
      reason:
        t.lines === 0
          ? "This investor no longer has a share of this note"
          : "The statement doesn't match the payments made in this investor's dates",
    });
  }

  return {
    ok: variances.length === 0,
    toleranceCents,
    variances,
    checkedNotes: new Set([...ties.values()].map((t) => t.noteId)).size,
  };
}

export async function generateInvestorStatementBatch(
  orgId: number,
  orgName: string,
  taxYear: number,
): Promise<InvestorStatementBatchResult> {
  const statements = await aggregateInvestorIncomeForYear(orgId, taxYear);
  const totalInvestorInterestCents = statements.reduce((s, x) => s + x.totalInterestCents, 0);

  // ── Reconciliation gate ───────────────────────────────────────────────
  // Rachel: refuse to render PDFs when the per-LP sum doesn't reconcile to
  // the underlying ledger. Surface the variance so the operator can fix
  // the split rows (or post the missing payment) before sending anything.
  const reconciliation = await reconcileInvestorStatements(orgId, taxYear, statements);
  if (!reconciliation.ok) {
    logger.error(
      "investorStatement.batch.reconciliation_failed",
      new Error(`Statement batch refused: ${reconciliation.variances.length} note(s) failed reconciliation`),
      {
        metadata: {
          orgId,
          taxYear,
          variances: reconciliation.variances.length,
          checkedNotes: reconciliation.checkedNotes,
          firstVariance: reconciliation.variances[0],
        },
      },
    );
    return {
      taxYear,
      statements,
      totalInvestorInterestCents,
      pdfs: [], // intentionally empty — caller MUST NOT email these.
      reconciliation,
    };
  }

  const pdfs = statements.map((stmt) => {
    const { pdfBase64 } = renderInvestorStatementPdf(taxYear, orgName, stmt);
    return {
      investorName: stmt.investorName,
      pdfBase64,
      totalCents: stmt.totalInterestCents,
    };
  });
  logger.info("investorStatement.batch.completed", {
    metadata: { orgId, taxYear, statements: statements.length, total: totalInvestorInterestCents, reconciledNotes: reconciliation.checkedNotes },
  });
  return { taxYear, statements, totalInvestorInterestCents, pdfs, reconciliation };
}
