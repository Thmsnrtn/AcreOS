/**
 * DEFECT-0171 — the Today note widgets read the WHOLE book.
 *
 * The note-investor, note-originator and note-servicer widgets summed
 * `GET /api/notes`, the capped newest-first table read (5,000 rows). On a book
 * past the cap every tile was short, and the notes it dropped were the OLDEST.
 * `GET /api/notes/book-summary` now computes the same figures over every live
 * note on the server.
 *
 * The seed is 5,003 active notes on a real database. The three OLDEST carry the
 * only large balances, the only past-due dates, the only fees and the only
 * escrow — exactly the rows the capped list drops. Around them sit the rows the
 * figures must NOT count: a paid-off note, a soft-deleted note and another
 * org's notes.
 *
 * Founder ruling 2026-12-20, items 5 and 6. A third org holds the shapes where
 * Today's old rule and Finance's split, plus the "Try with sample data" book:
 *   - a note stored as "delinquent" with a future due date — open and late (the
 *     old "active"-only population dropped it from every figure);
 *   - two "active" notes on a "30_days" ladder status with a future due date —
 *     open, NOT late (the ladder column is not the rule). Two, so a ladder
 *     rule that also dropped the stored-"delinquent" note cannot net to 1;
 *   - two sample notes on a SAMPLE- parcel, past due, with fees and escrow —
 *     counted nowhere, and reported as `sampleNotesExcluded`.
 *
 * Org D (2026-12-20, ruling 5, the follow-up): the other surfaces the hand-off
 * listed — GET /api/notes/delinquent, the portfolio summary, the aging report
 * and the high-churn-risk alert's SQL population — read back over one book of
 * the shapes where their old rules split, plus the list's sample label.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("noteWidgetsReadTheWholeBook.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Authentication and org resolution are not under test: the org arrives on a header.
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "test-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")) }; next(); } };
});

const tag = `nwb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
let orgA = 0;
let orgB = 0;
let orgC = 0;
let orgD = 0;
let app: express.Express;

/** Beyond the list's 5,000-row cap. */
const ORDINARY = 5000;
const OLDEST = 3;

async function makeOrg(suffix: string, timezone = "UTC"): Promise<number> {
  const { pool } = await import("../../server/db");
  const r = await pool.query(
    // UTC lenders (2026-12-21): late is counted from the lender's calendar day,
    // and the due dates below are seeded from the UTC day. In the column's
    // default zone (New York) "1 day past due" was "due today" until 5am UTC.
    // The zone itself is covered by dueDatesAreCalendarDays.test.tsx.
    `INSERT INTO organizations (name, slug, owner_id, legal_entity_name, onboarding_completed, timezone)
     VALUES ($1, $2, $3, $1, true, $4) RETURNING id`,
    [`${tag} ${suffix}`, `${tag}-${suffix}`, `${tag}-${suffix}-owner`, timezone],
  );
  const id = Number(r.rows[0].id);
  orgIds.push(id);
  return id;
}

/**
 * `count` notes for `orgId`, created `ageDays` ago, inserted as plain VALUES
 * rows in chunks of 1,000. Each row shares the first twelve parameters and
 * carries only its own millisecond offset, so the order by created_at is
 * strict. Plain VALUES (not `FROM generate_series`) keeps the template one
 * the raw-SQL column gate can resolve and check against `notes`.
 */
async function seed(orgId: number, count: number, f: {
  ageDays: number; principal: number; balance: number; rate: number; term: number; payment: number;
  fee: number; escrow: boolean; ladder: string; status?: string; deleted?: boolean;
  /** Next payment this many days away (negative = past due). Default 10. */
  dueInDays?: number;
  propertyId?: number | null;
}) {
  const { pool } = await import("../../server/db");
  const shared = [orgId, f.principal, f.balance, f.rate, f.term, f.payment, f.status ?? "active", f.fee, f.escrow,
    f.ladder, f.ageDays, f.deleted ?? false, f.dueInDays ?? 10, f.propertyId ?? null];
  const CHUNK = 1000;
  for (let start = 0; start < count; start += CHUNK) {
    const offsets = Array.from({ length: Math.min(CHUNK, count - start) }, (_, i) => start + i + 1);
    const rows = offsets.map((_, i) =>
      `($1, $2, $3, $4, $5, $6, now() - interval '400 days', now() - interval '370 days',
        now() + ($13::int * interval '1 day'), $7, $8, $9, $10,
        now() - ($11::int * interval '1 day') + ($${shared.length + i + 1}::int * interval '1 millisecond'),
        CASE WHEN $12 THEN now() ELSE NULL END, true, $14::int)`,
    ).join(",\n");
    await pool.query(
      `INSERT INTO notes (organization_id, original_principal, current_balance, interest_rate, term_months,
                          monthly_payment, start_date, first_payment_date, next_payment_date, status,
                          service_fee, tax_escrow_enabled, delinquency_status, created_at, deleted_at,
                          atr_determination_completed, property_id)
       VALUES ${rows}`,
      [...shared, ...offsets],
    );
  }
}

/** A parcel for `orgId`; an APN starting "SAMPLE-" is the sample book's marker. */
async function parcel(orgId: number, apn: string): Promise<number> {
  const { pool } = await import("../../server/db");
  const r = await pool.query(
    `INSERT INTO properties (organization_id, apn, county, state, size_acres) VALUES ($1, $2, 'Test', 'AZ', 1) RETURNING id`,
    [orgId, apn],
  );
  return Number(r.rows[0].id);
}

const get = (orgId: number) => request(app).get("/api/notes/book-summary").set("x-test-org-id", String(orgId));

beforeAll(async () => {
  if (!realDbAvailable) return;
  orgA = await makeOrg("a");
  orgB = await makeOrg("b");
  orgC = await makeOrg("c");
  // The three OLDEST notes, 20 days past due: the rows a newest-first 5,000-row list drops.
  await seed(orgA, OLDEST, { ageDays: 900, dueInDays: -20, principal: 60000, balance: 50000, rate: 5, term: 360, payment: 500, fee: 25, escrow: true, ladder: "current" });
  await seed(orgA, ORDINARY, { ageDays: 30, principal: 2000, balance: 1000, rate: 10, term: 120, payment: 10, fee: 0, escrow: false, ladder: "current" });
  // Not active, not live, not this org: none of these may count.
  await seed(orgA, 1, { ageDays: 10, principal: 9e6, balance: 9e6, rate: 20, term: 12, payment: 9e5, fee: 999, escrow: true, ladder: "delinquent", status: "paid_off" });
  await seed(orgA, 1, { ageDays: 10, principal: 9e6, balance: 9e6, rate: 20, term: 12, payment: 9e5, fee: 999, escrow: true, ladder: "delinquent", deleted: true });
  await seed(orgB, 2, { ageDays: 10, principal: 9e6, balance: 9e6, rate: 20, term: 12, payment: 9e5, fee: 999, escrow: true, ladder: "delinquent" });

  // Org C: where the two rules split, and the sample book.
  const realParcel = await parcel(orgC, `${tag}-REAL-1`);
  const sampleParcel = await parcel(orgC, `SAMPLE-${tag}-1`);
  await seed(orgC, 1, { ageDays: 20, principal: 1500, balance: 1000, rate: 6, term: 60, payment: 20, fee: 0, escrow: false, ladder: "current", propertyId: realParcel });
  await seed(orgC, 1, { ageDays: 20, principal: 2500, balance: 2000, rate: 6, term: 60, payment: 40, fee: 0, escrow: false, ladder: "current", status: "delinquent" });
  await seed(orgC, 2, { ageDays: 20, principal: 2250, balance: 2000, rate: 6, term: 60, payment: 40, fee: 0, escrow: false, ladder: "30_days" });
  await seed(orgC, 2, { ageDays: 20, dueInDays: -20, principal: 9000, balance: 8000, rate: 12, term: 24, payment: 400, fee: 50, escrow: true, ladder: "current", propertyId: sampleParcel });

  // Org D — one note per shape (balances are distinct so every sum is checkable):
  //   D1 active, due today            performing (old /delinquent listed it)
  //   D2 active, 1 day past due       late
  //   D3 stored "delinquent", +10d    late (old /delinquent, summary and aging dropped it)
  //   D4 active, no due date          unknown (old aging called it current)
  //   D5 active, +10d, ladder "seriously_delinquent"   performing (old alert: at risk)
  //   D6 active, 20 days past due, ladder "current"    late and at serious risk
  //   D7 paid_off, 20 days past due, ladder "default_candidate"   excluded (old alert: at risk)
  //   D8 sample parcel, active, 5 days past due        late, listed and labelled, never in real-book figures
  orgD = await makeOrg("d");
  const dSample = await parcel(orgD, `SAMPLE-${tag}-D`);
  const dShape = (balance: number, f: Partial<Parameters<typeof seed>[2]>) =>
    seed(orgD, 1, { ageDays: 20, principal: balance + 100, balance, rate: 6, term: 60, payment: 10, fee: 0, escrow: false, ladder: "current", ...f });
  await dShape(101, { dueInDays: 0 });
  await dShape(102, { dueInDays: -1 });
  await dShape(103, { dueInDays: 10, status: "delinquent" });
  await dShape(104, { dueInDays: 10 });
  await dShape(105, { dueInDays: 10, ladder: "seriously_delinquent" });
  await dShape(106, { dueInDays: -20 });
  await dShape(107, { dueInDays: -20, status: "paid_off", ladder: "default_candidate" });
  await dShape(108, { dueInDays: -5, propertyId: dSample });
  {
    const { pool } = await import("../../server/db");
    await pool.query(`UPDATE notes SET next_payment_date = NULL WHERE organization_id = $1 AND current_balance = 104`, [orgD]);
  }

  const { registerFinanceRoutes } = await import("../../server/routes-finance");
  app = express();
  app.use(express.json());
  registerFinanceRoutes(app);
}, 120_000);

afterAll(async () => {
  if (!realDbAvailable) return;
  const { pool } = await import("../../server/db");
  for (const id of orgIds) {
    await pool.query(`DELETE FROM notes WHERE organization_id = $1`, [id]);
    await pool.query(`DELETE FROM properties WHERE organization_id = $1`, [id]);
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [id]);
  }
});

describe.runIf(realDbAvailable)("GET /api/notes/book-summary — the Today note widgets' figures over every live note", () => {
  it("counts all 5,003 active notes, including the three oldest that the capped list drops", async () => {
    const r = await get(orgA);
    expect(r.status).toBe(200);
    const b = r.body;
    expect(b.activeCount).toBe(ORDINARY + OLDEST);
    expect(b.outstanding).toBe(ORDINARY * 1000 + OLDEST * 50000); // 5,150,000 — the list stops at 5,000,000
    expect(b.monthlyIncome).toBe(ORDINARY * 10 + OLDEST * 500);
    expect(b.financed).toBe(ORDINARY * 2000 + OLDEST * 60000);
    expect(b.weightedRate).toBeCloseTo((ORDINARY * 1000 * 10 + OLDEST * 50000 * 5) / (ORDINARY * 1000 + OLDEST * 50000), 9);
    expect(b.averageRate).toBeCloseTo((ORDINARY * 10 + OLDEST * 5) / (ORDINARY + OLDEST), 9);
    expect(b.averageTermMonths).toBe(Math.round((ORDINARY * 120 + OLDEST * 360) / (ORDINARY + OLDEST)));
    // The past-due dates, the fees and the escrow live ONLY on the oldest three.
    expect(b.delinquentCount).toBe(OLDEST);
    expect(b.monthlyServiceFees).toBe(OLDEST * 25);
    expect(b.escrowCount).toBe(OLDEST);
    expect(b.sampleNotesExcluded).toBe(0);
  });

  it("Today's late count is Finance's: a stored-'delinquent' note counts, a ladder label alone does not (ruling #5)", async () => {
    const r = await get(orgC);
    expect(r.status).toBe(200);
    expect(r.body.activeCount).toBe(4);
    expect(r.body.delinquentCount).toBe(1);
    const fin = await request(app).get("/api/notes/finance-figures").set("x-test-org-id", String(orgC));
    expect(fin.status).toBe(200);
    expect(r.body.delinquentCount).toBe(fin.body.book.lateCount);
    expect(r.body.activeCount).toBe(fin.body.book.openCount);
    expect(r.body.outstanding).toBe(fin.body.book.openBalance);
  });

  it("sample notes are not counted in any figure, and are reported as left out (ruling #6)", async () => {
    const b = (await get(orgC)).body;
    expect(b.activeCount).toBe(4);
    expect(b.outstanding).toBe(1000 + 2000 + 2 * 2000);
    expect(b.monthlyIncome).toBe(20 + 40 + 2 * 40);
    expect(b.financed).toBe(1500 + 2500 + 2 * 2250);
    expect(b.monthlyServiceFees).toBe(0);
    expect(b.escrowCount).toBe(0);
    expect(b.averageRate).toBe(6);
    expect(b.sampleNotesExcluded).toBe(2);
  });

  it("the capped list this replaces really does stop short on this book (the seed reaches past the cap)", async () => {
    const { storage } = await import("../../server/storage");
    const listed = await storage.getNotes(orgA);
    expect(listed.length).toBe(5000);
    expect(listed.some((n) => Number(n.currentBalance) === 50000)).toBe(false);
  });

  // (2026-12-20, the Map door's servicing strip) `mostLate` names the most
  // delinquent real note. The three oldest notes are the only late ones in
  // org A, and they are exactly the rows the capped list drops: picked from
  // that list, the strip could never name any of them.
  it("mostLate is one of the three oldest notes — rows the capped list does not hold — with its days past due", async () => {
    const b = (await get(orgA)).body;
    expect(b.mostLate).not.toBeNull();
    const { pool } = await import("../../server/db");
    const oldest = await pool.query(
      `SELECT id FROM notes WHERE organization_id = $1 AND current_balance = 50000 AND deleted_at IS NULL`,
      [orgA],
    );
    expect(oldest.rows.map((r: { id: number }) => Number(r.id))).toContain(b.mostLate.noteId);
    // 20 calendar days by the seed; a run straddling midnight may read 19 or 21.
    expect(b.mostLate.daysPastDue).toBeGreaterThanOrEqual(19);
    expect(b.mostLate.daysPastDue).toBeLessThanOrEqual(21);
    const { storage } = await import("../../server/storage");
    const listed = await storage.getNotes(orgA);
    expect(listed.some((n) => n.id === b.mostLate.noteId)).toBe(false);
  });

  it("mostLate: a note late only by its stored status reports no day count, and sample notes are never it (rulings 5, 6)", async () => {
    // Org C's real book: one stored-"delinquent" note, due in ten days — late by
    // status alone. The two sample notes are 20 days past due and must not win.
    const b = (await get(orgC)).body;
    expect(b.mostLate).not.toBeNull();
    expect(b.mostLate.daysPastDue).toBeNull();
    const { pool } = await import("../../server/db");
    const r = await pool.query(`SELECT status FROM notes WHERE id = $1`, [b.mostLate.noteId]);
    expect(r.rows[0].status).toBe("delinquent");
  });

  it("mostLate is the OLDEST-due late note, over a book whose late notes differ in due date", async () => {
    // Org D's real late notes: D2 (1 day past due), D3 (stored "delinquent",
    // due in ten days) and D6 (20 days past due). The sample D8 (5 days) is
    // not in the real book. The worst is D6, and a pick of the newest late
    // note, or of the status-only one, would name another.
    const b = (await get(orgD)).body;
    expect(b.mostLate).not.toBeNull();
    const { pool } = await import("../../server/db");
    const r = await pool.query(`SELECT current_balance FROM notes WHERE id = $1`, [b.mostLate.noteId]);
    expect(Number(r.rows[0].current_balance)).toBe(106);
    expect(b.mostLate.daysPastDue).toBeGreaterThanOrEqual(19);
    expect(b.mostLate.daysPastDue).toBeLessThanOrEqual(21);
  });

  it("mostLate is null when nothing is late", async () => {
    const b = (await get(orgB)).body;
    expect(b.delinquentCount).toBe(0);
    expect(b.mostLate).toBeNull();
  });

  it("another org sees only its own two notes", async () => {
    const r = await get(orgB);
    expect(r.status).toBe(200);
    expect(r.body.activeCount).toBe(2);
    expect(r.body.outstanding).toBe(2 * 9e6);
  });
});

describe.runIf(realDbAvailable)("the other note surfaces, one rule (2026-12-20, ruling 5 follow-up)", () => {
  const getD = (path: string) => request(app).get(path).set("x-test-org-id", String(orgD));
  /** Org D's notes by balance — the shape key above. */
  const byBalance = async () => {
    const { readAllNotes } = await import("../../server/storage/wholeBookReads");
    const rows = await readAllNotes(orgD);
    return new Map(rows.map((n) => [Number(n.currentBalance), n]));
  };

  it("GET /api/notes/delinquent returns exactly the notes classifyNote calls late, oldest due first", async () => {
    const r = await getD("/api/notes/delinquent");
    expect(r.status).toBe(200);
    expect(r.body.map((n: { currentBalance: string }) => Number(n.currentBalance))).toEqual([106, 108, 102, 103]);
    // The same answer the rule gives over the same rows.
    const { lateNotes } = await import("../../shared/notes/noteBookReports");
    const rows = [...(await byBalance()).values()];
    const { clock } = await import("../../server/utils/clock");
    expect(r.body.map((n: { id: number }) => n.id).sort()).toEqual(lateNotes(rows, clock.now()).map((n) => n.id).sort());
    // A listed sample note is labelled.
    expect(r.body.map((n: { currentBalance: string; isSample: boolean }) => [Number(n.currentBalance), n.isSample])).toEqual([[106, false], [108, true], [102, false], [103, false]]);
  });

  it("the dunning ladder's work-set is a different set on purpose: due-today in, stored-'delinquent' out", async () => {
    const { storage } = await import("../../server/storage");
    const work = await storage.getDelinquentNotes(orgD);
    expect(work.map((n) => Number(n.currentBalance)).sort()).toEqual([101, 102, 106, 108]);
  });

  it("GET /api/notes keeps the sample note in the list and labels it, and only it", async () => {
    const r = await getD("/api/notes");
    expect(r.status).toBe(200);
    expect(r.body).toHaveLength(8);
    const flags = new Map(r.body.map((n: { currentBalance: string; isSample: boolean }) => [Number(n.currentBalance), n.isSample]));
    expect(flags.get(108)).toBe(true);
    for (const b of [101, 102, 103, 104, 105, 106, 107]) expect(flags.get(b), String(b)).toBe(false);
  });

  it("the portfolio summary counts the open real book and classifyNote's late count", async () => {
    const r = await getD("/api/finance/portfolio-summary");
    expect(r.status).toBe(200);
    // Real book: D1–D7. Open: D1–D6. Late: D2, D3, D6.
    expect(r.body.activeNotes).toBe(6);
    expect(r.body.delinquentCount).toBe(3);
    expect(r.body.delinquencyRate).toBe(50);
    expect(r.body.byBook.sellerFinance.delinquentCount).toBe(3);
    expect(r.body.totalPortfolioValue).toBe(101 + 102 + 103 + 104 + 105 + 106);
    const slice = (s: string) => r.body.statusBreakdown.find((x: { status: string }) => x.status === s);
    expect(slice("active").count).toBe(5);
    expect(slice("delinquent")).toEqual({ status: "delinquent", count: 1, value: 103 });
    // And it is the Finance tiles' answer over the same real book.
    const fin = await getD("/api/notes/finance-figures");
    expect(r.body.delinquentCount).toBe(fin.body.book.lateCount);
    expect(r.body.activeNotes).toBe(fin.body.book.openCount);
  });

  it("the aging report buckets every open real note; no due date is 'unknown', not current", async () => {
    const r = await getD("/api/finance/delinquency");
    expect(r.status).toBe(200);
    expect(r.body.totalDelinquentNotes).toBe(3);
    expect(r.body.agingBuckets.current).toEqual({ count: 2, value: 101 + 105 });
    expect(r.body.agingBuckets.days30).toEqual({ count: 3, value: 102 + 103 + 106 });
    expect(r.body.agingBuckets.unknown).toEqual({ count: 1, value: 104 });
    expect(r.body.atRiskAmount).toBe(102 + 103 + 106);
    // Every bucket the route serves is agingReport's, key for key, over the
    // same real book (the sample note, 108, is not in the aging). days90
    // (61–90) is in this list, so a route that drops it fails here.
    const { agingReport } = await import("../../shared/notes/noteBookReports");
    const { clock } = await import("../../server/utils/clock");
    const realRows = [...(await byBalance()).values()].filter((n) => Number(n.currentBalance) !== 108);
    const a = agingReport(realRows, clock.now());
    for (const k of ["current", "days30", "days60", "days90", "days90Plus", "unknown"] as const) {
      expect(r.body.agingBuckets[k]?.count, k).toBe(a.buckets[k].length);
      expect(r.body.byBook.sellerFinance.agingBuckets[k]?.count, `sellerFinance.${k}`).toBe(a.buckets[k].length);
    }
    expect(r.body.delinquencyRate).toBe(50);
  });

  it("the high-churn-risk alert's figures: open notes, at risk by days past due — the ladder column is not read", async () => {
    const { noteRiskFigures } = await import("../../server/storage/bookAggregates");
    // Not real-only (unchanged): open = D1–D6 + D8; at risk = D6 only (20 days ≥ 16).
    expect(await noteRiskFigures(orgD)).toEqual({ activeCount: 7, atRiskCount: 1, atRiskBalance: 106 });
  });
});

/**
 * (2026-12-21) A due date is a calendar day, and it is the lender's calendar
 * that says when it has passed. The two zones are 25 hours apart, so at any
 * hour at least one of these lenders is on a different day from UTC, and a
 * route that measured against the clock gets that lender's count wrong.
 */
describe.runIf(realDbAvailable)("late starts the lender's next day, on every Finance and Today note figure", () => {
  for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    it(`${zone}: due today is not late, due yesterday is`, async () => {
      const { pool } = await import("../../server/db");
      const orgId = await makeOrg(`zone-${zone.split("/")[1].toLowerCase()}`, zone);
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date());
      const base = { ageDays: 20, principal: 900, rate: 6, term: 60, payment: 10, fee: 0, escrow: false, ladder: "current" };
      await seed(orgId, 1, { ...base, balance: 201 });
      await seed(orgId, 1, { ...base, balance: 202 });
      await pool.query(
        `UPDATE notes SET next_payment_date = $2::date - (CASE WHEN current_balance = 202 THEN 1 ELSE 0 END)
          WHERE organization_id = $1`,
        [orgId, today],
      );
      const read = async (path: string) => {
        const r = await request(app).get(path).set("x-test-org-id", String(orgId));
        expect(r.status, path).toBe(200);
        return r.body;
      };
      expect((await read("/api/notes/finance-figures")).book.lateCount).toBe(1);
      const summary = await read("/api/notes/book-summary");
      expect(summary.delinquentCount).toBe(1);
      expect(summary.mostLate.daysPastDue).toBe(1);
      const listed = await read("/api/notes/delinquent");
      expect(listed.map((n: { currentBalance: string }) => Number(n.currentBalance))).toEqual([202]);
      expect((await read("/api/finance/portfolio-summary")).delinquentCount).toBe(1);
      expect((await read("/api/finance/delinquency")).totalDelinquentNotes).toBe(1);
    }, 30_000);
  }
});
