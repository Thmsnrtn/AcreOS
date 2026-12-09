/**
 * H-DEF-4, the third surface: dashboard stats carry the acquired book,
 * labelled.
 *
 * The hybrid walk named three shared surfaces that were serviced-only.
 * Finance portfolio-summary and /finance/delinquency were cured, and they
 * are pinned in acquiredBookCrossBook.test.ts. The third, dashboard stats
 * (`storage.getDashboardStats`), still read the `notes` table only.
 *
 * Today's page reads only its lead and property counts. The note figures
 * reach the customer through Pax: `get_dashboard_stats` on the chat path and
 * `get_dashboard_stats_view` on the support path both return this object.
 * So an org whose notes were bought, not originated, was told by Pax that
 * it had no active notes.
 *
 * This runs the real repository method, and the real chat tool, against a
 * database built from this repo:
 *  - the seller-finance figures stay where they were, and are restated
 *    under their label;
 *  - the acquired book appears under ITS label, computed live (a note
 *    whose next due date has passed is counted delinquent, whatever its
 *    stored columns say);
 *  - the books are never summed into one unlabelled number;
 *  - another org's acquired note never reaches these figures (the canary).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("dashboardStatsCarryAcquiredBook.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `dsab${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
const DAY = 86_400_000;
const isoDate = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

async function makeOrg(suffix: string): Promise<number> {
  const { pool } = await import("../../server/db");
  const r = await pool.query(
    `INSERT INTO organizations (name, slug, owner_id, legal_entity_name, onboarding_completed, onboarding_data)
     VALUES ($1, $2, $3, $1, true, '{"businessType":"hybrid"}'::jsonb) RETURNING id`,
    [`${tag} ${suffix}`, `${tag}-${suffix}`, `${tag}-${suffix}-owner`],
  );
  const id = Number(r.rows[0].id);
  orgIds.push(id);
  return id;
}

async function addAcquiredNote(orgId: number, n: { num: string; status: string; balanceCents: number; paymentCents: number; nextDue: string }) {
  const { pool } = await import("../../server/db");
  await pool.query(
    `INSERT INTO acquired_notes (organization_id, note_number, original_principal_cents, current_balance_cents, interest_rate_bps,
       term_months, payment_amount_cents, payment_due_day, origination_date, maturity_date, acquisition_date,
       acquisition_price_cents, status, payer_name, next_payment_date)
     VALUES ($1, $2, 1800000, $3, 800, 120, $4, 1, '2024-01-01', '2034-01-01', '2026-10-01', 1500000, $5, 'SYNTHETIC Payer', $6)`,
    [orgId, `${tag}-${n.num}`, n.balanceCents, n.paymentCents, n.status, n.nextDue],
  );
}

let orgA = 0;

beforeAll(async () => {
  if (!realDbAvailable) return;
  const { pool } = await import("../../server/db");
  orgA = await makeOrg("a");
  const orgB = await makeOrg("b");
  // Org A's serviced (seller-finance) book: one active note, $500 a month.
  await pool.query(
    `INSERT INTO notes (organization_id, original_principal, current_balance, interest_rate, term_months, monthly_payment, start_date, first_payment_date, status, atr_determination_completed)
     VALUES ($1, '50000', '48000', '9', 120, '500.00', now() - interval '60 days', now() - interval '30 days', 'active', true)`,
    [orgA],
  );
  // Org A's acquired book: one live note past its due date (the walk's
  // shape: stored columns still say current) and one paid off.
  await addAcquiredNote(orgA, { num: "LIVE", status: "performing", balanceCents: 1_785_000, paymentCents: 24_266, nextDue: isoDate(-10) });
  await addAcquiredNote(orgA, { num: "PAID", status: "paid_off", balanceCents: 0, paymentCents: 24_266, nextDue: isoDate(30) });
  // The canary: another org's acquired note, large enough to be unmistakable.
  await addAcquiredNote(orgB, { num: "CANARY", status: "performing", balanceCents: 9_999_900, paymentCents: 99_999, nextDue: isoDate(5) });
});

afterAll(async () => {
  if (!realDbAvailable) return;
  const { pool } = await import("../../server/db");
  for (const id of orgIds) {
    await pool.query(`DELETE FROM acquired_notes WHERE organization_id = $1`, [id]);
    await pool.query(`DELETE FROM notes WHERE organization_id = $1`, [id]);
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [id]);
  }
  await pool.end();
});

describe.runIf(realDbAvailable)("dashboard stats carry the acquired book, labelled (H-DEF-4)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  it("keeps the seller-finance figures, and restates them under their label", async () => {
    const { storage } = await import("../../server/storage");
    const stats = await storage.getDashboardStats(orgA);
    expect(stats.activeNotes).toBe(1);
    expect(Number(stats.monthlyRevenue)).toBe(500);
    expect(stats.byBook.sellerFinance).toEqual({ book: "seller_finance", activeNotes: 1, monthlyRevenue: stats.monthlyRevenue });
  });

  it("carries the acquired book under its own label, live, and only this org's", async () => {
    const { storage } = await import("../../server/storage");
    const stats = await storage.getDashboardStats(orgA);
    expect(stats.byBook.acquired).toEqual({
      book: "acquired",
      totalNotes: 2,
      activeNotes: 1,
      totalPortfolioValue: 17_850,
      totalMonthlyPayment: 242.66,
      // Derived from next_payment_date (10 days ago), not the stored
      // delinquency_status column, which still says 'current'.
      delinquentCount: 1,
      undeterminableCount: 0,
    });
  });

  it("never sums the books into the unlabelled top-level figures", async () => {
    const { storage } = await import("../../server/storage");
    const stats = await storage.getDashboardStats(orgA);
    // A merge would read 2 active notes and $742.66 a month.
    expect(stats.activeNotes).toBe(1);
    expect(Number(stats.monthlyRevenue)).toBe(500);
  });

  it("reaches Pax: the chat path's get_dashboard_stats returns the acquired book", async () => {
    const { storage } = await import("../../server/storage");
    const { executeTool } = await import("../../server/ai/tools");
    const org = await storage.getOrganization(orgA);
    const result = await executeTool("get_dashboard_stats", {}, org!, { origin: "chat" } as never);
    expect(result.success, JSON.stringify(result).slice(0, 300)).toBe(true);
    expect(result.data?.byBook?.acquired?.activeNotes).toBe(1);
    expect(result.data?.byBook?.acquired?.book).toBe("acquired");
  });
});
