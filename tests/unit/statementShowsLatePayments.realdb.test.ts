/**
 * A payment recorded after its month's statement was issued is on the next one
 * (real database, both loan books). SYNTHETIC data.
 *
 * A statement picks payments by date inside its month. A December 28 payment
 * typed in on January 5, after December's statement had been issued, was in no
 * month still to be billed, so no statement ever showed it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inflateSync } from "node:zlib";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("statementShowsLatePayments.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: vi.fn(async () => ({ success: true, messageId: "m", attempts: 1 })) },
}));

const tag = `late${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const DECEMBER = new Date("2098-12-31T00:00:00.000Z");
const JANUARY = new Date("2099-01-31T00:00:00.000Z");
const FEBRUARY = new Date("2099-02-28T00:00:00.000Z");
const MARCH = new Date("2099-03-31T00:00:00.000Z");

/** The words a pdfkit document prints: inflate each stream, join its hex runs. */
function pdfWords(pdf: Buffer): string {
  let words = "";
  for (const m of pdf.toString("latin1").matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content: string;
    try {
      content = inflateSync(Buffer.from(m[1], "latin1")).toString("latin1");
    } catch {
      continue; // a font or image, not text
    }
    for (const run of content.matchAll(/\[(.*?)\] TJ/g)) {
      words += [...run[1].matchAll(/<([0-9a-f]+)>/g)].map((h) => Buffer.from(h[1], "hex").toString("latin1")).join("") + "\n";
    }
  }
  return words;
}

describe.runIf(realDbAvailable)("late-recorded payments reach the borrower's next statement", () => {
  let lender: import("../helpers/statementLoan").StatementLender;

  async function issue(asOf: Date, issuedAt: string) {
    const { db } = await import("../../server/db");
    const { periodicStatements } = await import("@shared/schema");
    const { and, eq } = await import("drizzle-orm");
    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
    const result = await generateStatementsForCycle(lender.orgId, asOf);
    expect(result.errors).toEqual([]);
    await db
      .update(periodicStatements)
      .set({ generatedAt: new Date(issuedAt) })
      .where(and(eq(periodicStatements.organizationId, lender.orgId), eq(periodicStatements.cycleEnd, asOf.toISOString().slice(0, 10))));
  }

  async function statement(loanId: string, cycleStart: string) {
    const { db } = await import("../../server/db");
    const { periodicStatements } = await import("@shared/schema");
    const { and, eq } = await import("drizzle-orm");
    const [s] = await db
      .select()
      .from(periodicStatements)
      .where(
        and(
          eq(periodicStatements.organizationId, lender.orgId),
          eq(periodicStatements.loanId, loanId),
          eq(periodicStatements.cycleStart, cycleStart),
        ),
      );
    return s;
  }

  const loans = () =>
    [
      { loanId: lender.noteId, loanType: "note" },
      { loanId: lender.acquiredId, loanType: "acquired_note" },
    ] as const;

  beforeAll(async () => {
    const { seedStatementLender, recordPayment } = await import("../helpers/statementLoan");
    lender = await seedStatementLender(tag, new Date("2098-01-01T00:00:00Z"));
    const pay = async (paidOn: string, recordedAt: string, principalCents: number, interestCents: number) => {
      for (const loan of loans()) await recordPayment({ orgId: lender.orgId, ...loan, paidOn, recordedAt, principalCents, interestCents });
    };
    // Before the loan's first statement: history, never carried forward.
    await pay("2098-11-10", "2098-11-10T12:00:00Z", 10_001, 100);
    await pay("2098-12-10", "2098-12-10T12:00:00Z", 20_001, 60_000);
    await issue(DECEMBER, "2099-01-01T09:05:00Z");
    // The late one: paid December 28, typed in January 5.
    await pay("2098-12-28", "2099-01-05T12:00:00Z", 30_003, 50_005);
    await pay("2099-01-15", "2099-01-15T12:00:00Z", 40_001, 40_002);
    await issue(JANUARY, "2099-02-01T09:05:00Z");
    await issue(FEBRUARY, "2099-03-01T09:05:00Z");
  }, 60_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    const { removeStatementLender } = await import("../helpers/statementLoan");
    if (lender) await removeStatementLender(lender.orgId);
    await pool.end();
  });

  it("January's statement lists it with its real date, and the figures add up to the list", async () => {
    for (const { loanId, loanType } of loans()) {
      const january = await statement(loanId, "2099-01-01");
      expect(january.transactions, loanType).toEqual([
        expect.objectContaining({ date: "2098-12-28", label: "Payment received, recorded after your last statement", amountCents: 80_008 }),
        expect.objectContaining({ date: "2099-01-15", label: "Payment received", amountCents: 80_003 }),
      ]);
      expect(january.pastPaymentBreakdown, loanType).toMatchObject({ principalCents: 70_004, interestCents: 90_007 });
      // It was paid in 2098, so it is not in 2099's year to date.
      expect([january.ytdPrincipalCents, january.ytdInterestCents], loanType).toEqual([40_001, 40_002]);
    }
  });

  it("the statement already issued is untouched, and no later one repeats it", async () => {
    for (const { loanId, loanType } of loans()) {
      const december = await statement(loanId, "2098-12-01");
      expect(december.transactions.map((t) => t.date), loanType).toEqual(["2098-12-10"]);
      expect(december.pastPaymentBreakdown, loanType).toMatchObject({ principalCents: 20_001, interestCents: 60_000 });
      const february = await statement(loanId, "2099-02-01");
      expect(february.transactions, loanType).toEqual([]);
    }
  });

  it("a payment that also uses held money shows what the borrower sent that day", async () => {
    const { recordPayment } = await import("../helpers/statementLoan");
    for (const loan of loans()) {
      const paid = { orgId: lender.orgId, ...loan };
      await recordPayment({ ...paid, paidOn: "2099-03-05", recordedAt: "2099-03-05T12:00:00Z", principalCents: 0, interestCents: 0, heldCents: 30_000 });
      await recordPayment({ ...paid, paidOn: "2099-03-10", recordedAt: "2099-03-10T12:00:00Z", principalCents: 40_001, interestCents: 40_002, heldCents: -30_000 });
    }
    await issue(MARCH, "2099-04-01T09:05:00Z");
    for (const { loanId, loanType } of loans()) {
      const march = await statement(loanId, "2099-03-01");
      expect(march.transactions, loanType).toEqual([
        { date: "2099-03-05", label: "Partial payment (held)", amountCents: 30_000, appliedTo: "suspense" },
        { date: "2099-03-10", label: "Payment received", amountCents: 50_003, appliedTo: "principal/interest" },
      ]);
      expect(march.pastPaymentBreakdown, loanType).toMatchObject({ principalCents: 40_001, interestCents: 40_002, unappliedCents: 0, totalReceivedCents: 80_003 });
    }
  });

  it("the PDF says so in words, and only when there is one", async () => {
    const { renderPeriodicStatementPdf } = await import("../../server/services/periodicStatements/pdf");
    const words = async (cycleStart: string) => {
      const doc = await renderPeriodicStatementPdf({ statement: await statement(lender.noteId, cycleStart), orgName: "Lender" });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      const done = new Promise<void>((resolve) => doc.on("end", () => resolve()));
      doc.end();
      await done;
      return pdfWords(Buffer.concat(chunks)).replace(/\s+/g, " ");
    };
    const january = await words("2099-01-01");
    // A late run prints the live balance, so the statement says when that was.
    const made = (await statement(lender.noteId, "2099-01-01")).generatedAt.toISOString().slice(0, 10);
    expect(january).toContain(`Balances as of ${made}`);
    expect(january).toContain("These figures include payments dated before this cycle that were recorded after your last statement.");
    expect(january).toContain("Payments dated before 2099 count toward the year they were paid, not these totals.");
    const december = await words("2098-12-01");
    expect(december).toContain("This cycle (2098-12-01");
    expect(december).not.toContain("recorded after your last statement");
  });
});
