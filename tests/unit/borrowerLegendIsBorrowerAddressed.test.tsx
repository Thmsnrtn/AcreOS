// @vitest-environment jsdom
/**
 * N-G7 (bar (f) note_investor audit, 2026-12-08): what a BORROWER reads is
 * addressed to the borrower.
 *
 * Before: the portal told the borrower its figures were "computed from data
 * you provided" and to check them "with your attorney or CPA"; the lender's
 * §1026.41 statement told the borrower it "may be incomplete or contain
 * errors"; the account statement and the payoff quote said nothing about who
 * RangeMeridian is. Now every borrower artifact carries one legend
 * (shared/notes/borrowerLegend.ts): the lender keeps the account, RangeMeridian is
 * the software the lender uses, it is not the lender or servicer, it holds no
 * payment, and a wrong-looking figure goes to the lender.
 *
 * THE POPULATION is the borrower artifacts, enumerated below, each rendered
 * through its real renderer:
 *   1. the portal page legend      (RequiredDisclaimer type="borrower")
 *   2. the §1026.41 periodic statement (renderPeriodicStatementPdf)
 *   3. the portal account statement (renderBorrowerStatementPdf, type statement)
 *   4. the payoff quote PDF         (borrowerPayoffQuoteRoute.test.ts (7))
 * Out of it, on purpose: the settlement-rail payoff letter, which already
 * says RangeMeridian does not receive or hold payoff funds and also goes to closing
 * agents; and the borrower Form 1098 copy, whose posture is founder item N-G6.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

// 2026-12-21: the name comes from shared/brand.ts, as it does in the hook.
vi.mock("@/hooks/use-white-label", async () => { const { PRODUCT_NAME } = await import("@shared/brand"); return { useBrandName: () => PRODUCT_NAME }; });
vi.mock("@/components/ReadAloudButton", () => ({ ReadAloudButton: () => null }));

/** pdfkit stand-in that records every line of text it was asked to print. */
const PDF_TEXT = vi.hoisted(() => ({ lines: [] as string[], subject: "" as string | undefined }));
vi.mock("pdfkit", () => {
  class FakePdf {
    page = { width: 612 };
    y = 0;
    constructor(opts?: { info?: { Subject?: string } }) {
      PDF_TEXT.subject = opts?.info?.Subject;
    }
    rect() { return this; }
    fill() { return this; }
    font() { return this; }
    fontSize() { return this; }
    fillColor() { return this; }
    moveDown() { return this; }
    text(s: string) { PDF_TEXT.lines.push(s); return this; }
  }
  return { default: FakePdf };
});

import { PRODUCT_NAME } from "@shared/brand";
import { borrowerLegend } from "@shared/notes/borrowerLegend";
import { RequiredDisclaimer } from "../../client/src/components/required-disclaimer";
import { renderPeriodicStatementPdf } from "../../server/services/periodicStatements/pdf";
import {
  renderBorrowerStatementPdf,
  type BorrowerAccountStatementData,
} from "../../server/services/borrower/statementPdf";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");

/** Phrases written to the operator that a borrower must not be told. */
const OPERATOR_PHRASES = [/data you provided/i, /may be incomplete/i, /contain errors/i, /attorney/i, /\bCPA\b/];

describe("the legend itself", () => {
  it("names the lender, says what RangeMeridian is and is not, and sends a wrong figure to the lender", () => {
    const text = borrowerLegend("Linnea Lending LLC");
    expect(text.startsWith("Linnea Lending LLC keeps this loan account.")).toBe(true);
    expect(text).toContain(`${PRODUCT_NAME} is the software your lender uses`);
    expect(text).toContain(`${PRODUCT_NAME} is not your lender or servicer`);
    expect(text).toContain("it does not hold your payments");
    expect(text).toMatch(/contact Linnea Lending LLC\.$/);
  });

  it("a blank lender name reads 'your lender', capitalised where it opens the sentence", () => {
    for (const blank of [null, undefined, "", "   "]) {
      const text = borrowerLegend(blank);
      expect(text.startsWith("Your lender keeps this loan account.")).toBe(true);
      expect(text).toMatch(/contact your lender\.$/);
    }
  });

  it("carries the brand it is given (the portal passes the white-label name)", () => {
    expect(borrowerLegend("L", "Brand Co")).toContain("Brand Co is the software your lender uses");
    expect(borrowerLegend("L", "Brand Co")).not.toMatch(new RegExp(`RangeMeridian|${PRODUCT_NAME}`));
  });

  it("says none of the operator-addressed things", () => {
    for (const phrase of OPERATOR_PHRASES) expect(borrowerLegend("L")).not.toMatch(phrase);
  });
});

describe("1. the portal page", () => {
  it("renders the borrower legend with the lender's name", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => root.render(<RequiredDisclaimer type="borrower" lenderName="Linnea Lending LLC" />));
    const node = container.querySelector('[data-testid="required-disclaimer-borrower"]');
    expect(node).not.toBeNull();
    expect(node!.textContent).toContain(borrowerLegend("Linnea Lending LLC"));
    for (const phrase of OPERATOR_PHRASES) expect(node!.textContent).not.toMatch(phrase);
    act(() => root.unmount());
    container.remove();
  });

  it("borrower-portal.tsx shows the borrower legend, fed the lender's name, and no worksheet legend", () => {
    const src = stripComments(readFileSync(path.join(ROOT, "client/src/pages/borrower-portal.tsx"), "utf8"));
    expect(src).toMatch(/<RequiredDisclaimer\s+type="borrower"\s+lenderName=\{data\.lenderName\}\s*\/>/);
    expect(src).not.toMatch(/type="worksheet"/);
  });
});

describe("2. the §1026.41 periodic statement", () => {
  const statement = {
    cycleStart: "2026-11-01",
    cycleEnd: "2026-11-30",
    dueDate: "2026-12-01",
    generatedAt: "2026-11-30T12:00:00.000Z",
    amountDueCents: 50_000,
    interestRateBps: 900,
    principalBalanceCents: 4_000_000,
    payoffCents: 4_010_000,
    partialPaymentBalanceCents: 0,
    prepaymentPenaltyDisclosed: false,
    paymentApplicationExplanation: { principalCents: 20_000, interestCents: 30_000, escrowCents: 0, feesCents: 0 },
    pastPaymentBreakdown: { totalReceivedCents: 50_000, principalCents: 20_000, interestCents: 30_000, escrowCents: 0, feesCents: 0, unappliedCents: 0 },
    ytdPrincipalCents: 200_000,
    ytdInterestCents: 300_000,
    ytdEscrowCents: 0,
    ytdFeesCents: 0,
    transactions: [],
    delinquencyInfo: null,
  } as unknown as Parameters<typeof renderPeriodicStatementPdf>[0]["statement"];

  it("ends on the borrower legend in the servicer's name, and says no operator thing", async () => {
    PDF_TEXT.lines.length = 0;
    await renderPeriodicStatementPdf({ statement, orgName: "Linnea Lending LLC" });
    expect(PDF_TEXT.lines.length).toBeGreaterThan(20); // vacuity: the renderer ran
    expect(PDF_TEXT.lines[PDF_TEXT.lines.length - 1]).toBe(borrowerLegend("Linnea Lending LLC"));
    const printed = PDF_TEXT.lines.join("\n");
    for (const phrase of OPERATOR_PHRASES) expect(printed).not.toMatch(phrase);
  });

  // N-G2 (same audit): the statement cites §1026.41 only where the predicate
  // established that §1026.41 applies.
  it("an ORIGINATED-note statement makes no §1026.41 claim, in the text or the PDF metadata", async () => {
    PDF_TEXT.lines.length = 0;
    await renderPeriodicStatementPdf({ statement: { ...statement, loanType: "note" }, orgName: "Linnea Lending LLC" });
    expect(PDF_TEXT.lines.length).toBeGreaterThan(20);
    expect(PDF_TEXT.lines.join("\n")).not.toMatch(/1026|pursuant to/i);
    expect(PDF_TEXT.subject).toBe("Periodic loan statement");
    // The cycle line is still there, just without the claim.
    expect(PDF_TEXT.lines).toContain("Generated 2026-11-30 for billing cycle 2026-11-01 – 2026-11-30.");
  });

  it("an ACQUIRED-note statement (all four predicate gates passed) still cites §1026.41", async () => {
    PDF_TEXT.lines.length = 0;
    await renderPeriodicStatementPdf({ statement: { ...statement, loanType: "acquired_note" }, orgName: "Linnea Lending LLC" });
    expect(PDF_TEXT.lines).toContain(
      "This statement is provided pursuant to 12 C.F.R. §1026.41. Generated 2026-11-30 for billing cycle 2026-11-01 – 2026-11-30.",
    );
    expect(PDF_TEXT.subject).toBe("12 C.F.R. §1026.41 periodic statement");
  });
});

describe("3. the portal account statement", () => {
  /** jsPDF text, with PDF string escapes undone (as borrowerStatementPdf.test.ts reads it). */
  // 2026-12-21: wrapped lines are joined too, because where a line breaks depends on the product's name.
  const pdfText = (buf: Buffer) => buf.toString("latin1").replace(/\) Tj\s*T\* \(/g, " ").replace(/\\([()\\])/g, "$1");
  const base: BorrowerAccountStatementData = {
    type: "statement",
    generatedDate: "2026-11-17T15:00:00.000Z",
    borrowerName: "Casey Borrower",
    noteId: 42,
    originalPrincipal: 12000,
    currentBalance: 11980,
    interestRate: 10,
    monthlyPayment: 100,
    nextPaymentDate: "2026-12-01T12:00:00.000Z",
    autopayEnabled: true,
    payments: [{ date: "2026-11-01T12:00:00.000Z", amount: 100, principal: 20, interest: 80, method: "ACH" }],
    summary: { totalPaid: 100, totalPrincipal: 20, totalInterest: 80, paymentsCount: 1 },
  };

  it("carries the legend in the lender's name", () => {
    const text = pdfText(renderBorrowerStatementPdf({ ...base, lenderName: "Linnea Lending LLC" }));
    expect(text).toContain("Linnea Lending LLC keeps this loan account.");
    expect(text).toContain("is not your lender or servicer");
  });

  it("a statement with no lender name says 'Your lender', never a stand-in word", () => {
    const text = pdfText(renderBorrowerStatementPdf(base));
    expect(text).toContain("Your lender keeps this loan account.");
  });

  it("the route sends no stand-in lender word into the statement", () => {
    const src = stripComments(readFileSync(path.join(ROOT, "server/routes-borrower.ts"), "utf8"));
    expect(src).not.toMatch(/lenderName:\s*org\?\.name\s*\|\|\s*['"]Lender['"]/);
  });
});
