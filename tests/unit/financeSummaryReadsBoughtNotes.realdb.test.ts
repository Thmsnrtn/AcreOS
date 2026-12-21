/**
 * Pax's finance summary reads BOTH income books.
 *
 * `readFinanceSummaryForPax` (behind `get_finance_summary` on the chat path
 * and `get_finance_summary_view` on the support path) summed only `payments`,
 * the book for notes an org CARRIES (seller financing). Payments on notes an
 * org BOUGHT live in `note_payments`, the ledger the 1099-INT aggregation
 * reads. So a note investor asking "what did I take in this year?" was told
 * they had received nothing.
 *
 * This runs the real reader against a database built from this repo:
 *  - the bought book is reported under its own label, in dollars;
 *  - the window is applied to the DATE column (a payment the day before the
 *    window, and one on the first day after it, are both out);
 *  - an NSF reversal (a negative row) nets out of the total;
 *  - escrow is held apart, not counted as income;
 *  - the carried book is still read, and the two are never summed;
 *  - another org's payments never reach these figures (the canary).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("financeSummaryReadsBoughtNotes.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `fsbn${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
const NOW = new Date("2026-10-07T12:00:00Z"); // period "last_year" = 2025-01-01 .. 2025-12-31

async function makeOrg(suffix: string): Promise<number> {
  const { pool } = await import("../../server/db");
  const r = await pool.query(
    `INSERT INTO organizations (name, slug, owner_id, legal_entity_name, onboarding_completed, onboarding_data)
     VALUES ($1, $2, $3, $1, true, '{"businessType":"note_investor"}'::jsonb) RETURNING id`,
    [`${tag} ${suffix}`, `${tag}-${suffix}`, `${tag}-${suffix}-owner`],
  );
  const id = Number(r.rows[0].id);
  orgIds.push(id);
  return id;
}

async function addNote(orgId: number, num: string): Promise<string> {
  const { pool } = await import("../../server/db");
  const r = await pool.query(
    `INSERT INTO acquired_notes (organization_id, note_number, original_principal_cents, current_balance_cents, interest_rate_bps,
       term_months, payment_amount_cents, payment_due_day, origination_date, maturity_date, acquisition_date,
       acquisition_price_cents, status, payer_name)
     VALUES ($1, $2, 1800000, 1700000, 800, 120, 20000, 1, '2024-01-01', '2034-01-01', '2024-06-01', 1500000, 'performing', 'SYNTHETIC Payer')
     RETURNING id`,
    [orgId, `${tag}-${num}`],
  );
  return String(r.rows[0].id);
}

async function pay(orgId: number, noteId: string, date: string, p: { principal: number; interest: number; escrow?: number; late?: number; type?: string }) {
  const { pool } = await import("../../server/db");
  await pool.query(
    `INSERT INTO note_payments (organization_id, note_id, payment_date, principal_cents, interest_cents, escrow_cents, late_fee_cents, payment_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [orgId, noteId, date, p.principal, p.interest, p.escrow ?? 0, p.late ?? 0, p.type ?? "regular"],
  );
}

let orgA = 0;
let orgEmpty = 0;

beforeAll(async () => {
  if (!realDbAvailable) return;
  orgA = await makeOrg("a");
  const orgB = await makeOrg("b");
  orgEmpty = await makeOrg("empty");
  const a = await addNote(orgA, "A1");
  const b = await addNote(orgB, "B1");
  // In the window (2025):
  await pay(orgA, a, "2025-01-01", { principal: 10_000, interest: 9_000, escrow: 4_000 });
  await pay(orgA, a, "2025-06-01", { principal: 10_500, interest: 8_500, escrow: 4_000, late: 2_500 });
  await pay(orgA, a, "2025-12-31", { principal: 11_000, interest: 8_000, escrow: 4_000 });
  // A bounced payment backed out (negative row) — nets to zero with this one:
  await pay(orgA, a, "2025-07-01", { principal: 10_750, interest: 8_250, escrow: 4_000 });
  await pay(orgA, a, "2025-07-09", { principal: -10_750, interest: -8_250, escrow: -4_000, type: "nsf_reversal" });
  // Outside the window, on both edges:
  await pay(orgA, a, "2024-12-31", { principal: 999_999, interest: 999_999 });
  await pay(orgA, a, "2026-01-01", { principal: 888_888, interest: 888_888 });
  // Another org, inside the window — must never appear:
  await pay(orgB, b, "2025-05-01", { principal: 7_777_777, interest: 7_777_777, escrow: 7_777_777 });
});

afterAll(async () => {
  if (!realDbAvailable) return;
  const { pool } = await import("../../server/db");
  for (const id of orgIds) {
    await pool.query(`DELETE FROM note_payments WHERE organization_id = $1`, [id]);
    await pool.query(`DELETE FROM acquired_notes WHERE organization_id = $1`, [id]);
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [id]);
  }
});

describe.runIf(realDbAvailable)("Pax's finance summary reads the notes you bought, not only the notes you carry", () => {
  it("reports the bought book in dollars, windowed on the DATE column, net of the NSF reversal, escrow held apart", async () => {
    const { readFinanceSummaryForPax } = await import("../../server/services/paxAccountReads");
    const out = await readFinanceSummaryForPax(orgA, { period: "last_year", now: NOW });
    expect(out.from).toBe("2025-01-01");
    expect(out.to).toBe("2025-12-31");
    expect(out.boughtNotesIncomeRecorded).toMatchObject({
      payments: 5,
      principal: 315,
      interest: 255,
      lateFees: 25,
      totalReceived: 595,
      escrowHeld: 120,
    });
  });

  it("keeps the carried book separate, and never sums the two", async () => {
    const { readFinanceSummaryForPax } = await import("../../server/services/paxAccountReads");
    const out: Record<string, unknown> = await readFinanceSummaryForPax(orgA, { period: "last_year", now: NOW });
    expect(out.incomeRecorded).toMatchObject({ payments: 0, totalReceived: 0 });
    expect(out).not.toHaveProperty("totalIncome");
    expect(out).not.toHaveProperty("profit");
  });

  it("another org's payments never reach an org with none (the canary)", async () => {
    const { readFinanceSummaryForPax } = await import("../../server/services/paxAccountReads");
    const out = await readFinanceSummaryForPax(orgEmpty, { period: "last_year", now: NOW });
    expect(out.boughtNotesIncomeRecorded).toMatchObject({ payments: 0, totalReceived: 0, escrowHeld: 0 });
  });
});
